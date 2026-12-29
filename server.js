'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const TAU = Math.PI * 2;

const MAP_SIZES = Object.freeze(Object.assign(Object.create(null), {
  standard: Object.freeze({ w: 1600, h: 900 }),
  large: Object.freeze({ w: 2400, h: 1350 })
}));

function isValidMapSize(key) {
  return typeof key === 'string' && Object.hasOwn(MAP_SIZES, key);
}
const TRACK_N = 360;
const ROAD_HALF = 58;
const ROAD_HALF_SQ = ROAD_HALF * ROAD_HALF;
const MIN_TRACK_LENGTH = 700;
const MIN_SELF_DIST = 96;
const MIN_SELF_DIST_SQ = MIN_SELF_DIST * MIN_SELF_DIST;
const CHECKPOINTS = [45, 90, 135, 180, 225, 270, 315];
const TOTAL_LAPS = 3;

const TICK_HZ = 60;
const BROADCAST_HZ = 30;
const DT = 1 / TICK_HZ;
const TICK_MS = 1000 / TICK_HZ;
const TICKS_PER_BROADCAST = Math.max(1, Math.round(TICK_HZ / BROADCAST_HZ));
const MAX_SPEED = 376;
const OFF_SPEED = 260;
const ACCEL = 380;
const TURN_RATE = 9;
const MAX_TURN_STEP = TURN_RATE * DT;
const CAR_COLLISION_DIST = 26;
const CAR_COLLISION_DIST_SQ = CAR_COLLISION_DIST * CAR_COLLISION_DIST;
const COUNTDOWN_DURATION = 3.2;
const RECONNECT_GRACE_MS = 15000;
const LOBBY_HOST_GRACE_MS = 12000;
const LOBBY_RECONNECT_GRACE_MS = 60000;
const WS_PING_INTERVAL_MS = 10000;
const WS_STATE_BACKPRESSURE_BYTES = 8 * 1024;
const WS_MAX_PAYLOAD = 256 * 1024;
const WS_MAX_CONNECTIONS = 64;
const WS_MAX_CONNECTIONS_PER_IP = 12;
const WS_UNJOINED_TIMEOUT_MS = 10000;
const MAX_SPECTATORS = 12;
const MAX_TRACK_RAW_POINTS = 5000;
const WS_RATE_UNJOINED_BURST = 10;
const WS_RATE_UNJOINED_PER_SEC = 5;
const WS_RATE_JOINED_BURST = 90;
const WS_RATE_JOINED_PER_SEC = 60;
const WS_RATE_DRAW_BURST = 30;
const WS_RATE_DRAW_PER_SEC = 2;

function createTokenBucket(capacity, refillPerSec) {
  let tokens = capacity;
  let lastRefill = Date.now();
  return {
    take(cost = 1) {
      const now = Date.now();
      const elapsed = now - lastRefill;
      if (elapsed > 0) {
        tokens = Math.min(capacity, tokens + (elapsed / 1000) * refillPerSec);
        lastRefill = now;
      }
      if (tokens < cost) return false;
      tokens -= cost;
      return true;
    }
  };
}

const SLIPSTREAM_MIN_DIST = 30;
const SLIPSTREAM_MAX_DIST = 175;
const SLIPSTREAM_LAT_MAX = 26;
const SLIPSTREAM_ACCEL_BOOST = 1.30;
const SLIPSTREAM_SPEED_BOOST = 1.07;

const DRAG_ROAD = Math.exp(-0.35 * DT);
const DRAG_ROAD_SLIP = Math.sqrt(DRAG_ROAD);
const DRAG_OFF = DRAG_ROAD * DRAG_ROAD;
const LAT_DAMP_OFF_DRY = Math.exp(-7.0 * DT);
const LAT_DAMP_OFF_RAIN = Math.exp(-4.2 * DT);

const CAR_MODELS = [
  { id: 'f1', name: 'Formula 1', color: '#e11d2e' },
  { id: 'apollo', name: 'Apollo IE', color: '#a855f7' },
  { id: 'bugatti', name: 'Bugatti Chiron', color: '#2563eb' },
  { id: 'koenigsegg', name: 'Koenigsegg Jesko', color: '#f97316' },
  { id: 'mercedes', name: 'Mercedes-AMG GT', color: '#06b6d4' },
  { id: 'bmw', name: 'BMW M4 GT3', color: '#3b82f6' },
  { id: 'ferrari', name: 'Ferrari SF90', color: '#dc2626' },
  { id: 'porsche', name: 'Porsche 911 GT3 RS', color: '#22c55e' }
];
const VALID_CAR_MODELS = CAR_MODELS.map(m => m.id);
const CAR_MODEL_MAP = Object.fromEntries(CAR_MODELS.map(m => [m.id, m]));

const PLAYER_COLORS = ['#e11d2e', '#2563eb', '#f5c518', '#22c55e', '#f97316', '#a855f7', '#06b6d4', '#ec4899'];
const SPEED_SCALES = { slow: 0.7, normal: 1.0, fast: 1.3 };
const VALID_MODES = ['time', 'elimination', 'explosion'];
const VALID_SPEEDS = ['slow', 'normal', 'fast'];
const VALID_WEATHERS = ['sunny', 'rain', 'foggy'];
const VALID_BIOMES = ['europe', 'desert', 'monaco'];
const VALID_BOT_DIFFICULTIES = ['easy', 'medium', 'hard', 'mixed'];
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
const DEFAULT_PRESET_KEY = 'monza';
const PRESET_LABELS = Object.freeze({
  monza: 'Monza',
  monaco: 'Monako',
  silverstone: 'Silverstone',
  redbull: 'Red Bull Ring'
});
function isValidPresetKey(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(PRESET_CIRCUITS, key);
}
function buildTrackPreviewPath(points, targetCount = 28) {
  if (!Array.isArray(points) || points.length < 3) return '';
  const valid = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
    const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
    if (Number.isFinite(x) && Number.isFinite(y)) valid.push({ x, y });
  }
  if (valid.length < 3) return '';
  const count = Math.max(24, Math.min(36, Math.floor(Number(targetCount) || 28)));
  const sampled = [];
  const n = valid.length;
  const sampleLen = Math.min(n, count);
  for (let i = 0; i < sampleLen; i++) {
    sampled.push(valid[Math.floor((i * n) / sampleLen)]);
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < sampled.length; i++) {
    const p = sampled[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const span = Math.max(spanX, spanY, 1);
  const pad = 8;
  const inner = 64 - pad * 2;
  const scale = inner / span;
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
function buildPresetTrackPoints(key, worldW = 1600, worldH = 900) {
  const ctrl = isValidPresetKey(key) ? PRESET_CIRCUITS[key] : PRESET_CIRCUITS[DEFAULT_PRESET_KEY];
  const pts = [];
  const M = ctrl.length;
  for (let i = 0; i < M; i++) {
    const p0 = ctrl[i], p1 = ctrl[(i + 1) % M];
    for (let s = 0; s < 8; s++) {
      const t = s / 8;
      pts.push({ x: (p0[0] + (p1[0] - p0[0]) * t) * worldW, y: (p0[1] + (p1[1] - p0[1]) * t) * worldH });
    }
  }
  return pts;
}
const MIXED_TIERS = ['hard', 'medium', 'easy', 'hard', 'medium', 'easy', 'medium'];
const BOT_DRIVER_NAMES = [
  'Verstappen', 'Hamilton', 'Leclerc', 'Norris',
  'Alonso', 'Piastri', 'Sainz', 'Russell'
];
const BOT_DIFFICULTY_PROFILES = {
  easy: { speedFactor: 0.78, cornerSpeedFactor: 0.62, lookAhead: 14, wobbleAmp: 12, reactionRate: 4.5 },
  medium: { speedFactor: 0.90, cornerSpeedFactor: 0.76, lookAhead: 11, wobbleAmp: 6, reactionRate: 7.0 },
  hard: { speedFactor: 0.99, cornerSpeedFactor: 0.89, lookAhead: 9, wobbleAmp: 2, reactionRate: 10.0 }
};

function normalizeAngle(a) {
  if (!Number.isFinite(a)) return 0;
  a %= TAU;
  if (a > Math.PI) a -= TAU;
  else if (a < -Math.PI) a += TAU;
  return a === 0 ? 0 : a;
}

function circularIndexDist(a, b) {
  const diff = a >= b ? a - b : b - a;
  return diff <= TRACK_N - diff ? diff : TRACK_N - diff;
}

function signedCircularDelta(fromIdx, toIdx) {
  let d = (toIdx - fromIdx) % TRACK_N;
  if (d > 180) d -= TRACK_N;
  else if (d < -180) d += TRACK_N;
  return d === 0 ? 0 : d;
}

function distPointToSegmentSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + t * dx), ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

function distPointToSegment(px, py, ax, ay, bx, by) {
  return Math.sqrt(distPointToSegmentSq(px, py, ax, ay, bx, by));
}

function onSegment(ax, ay, bx, by, px, py) {
  return px >= Math.min(ax, bx) - 1e-9 && px <= Math.max(ax, bx) + 1e-9 &&
         py >= Math.min(ay, by) - 1e-9 && py <= Math.max(ay, by) + 1e-9;
}

function segmentsIntersect(a, b, c, d) {
  const ax = a.x, ay = a.y, bx = b.x, by = b.y, cx = c.x, cy = c.y, dx = d.x, dy = d.y;
  if (Math.max(ax, bx) < Math.min(cx, dx) - 1e-9 || Math.max(cx, dx) < Math.min(ax, bx) - 1e-9 ||
      Math.max(ay, by) < Math.min(cy, dy) - 1e-9 || Math.max(cy, dy) < Math.min(ay, by) - 1e-9) return false;
  const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  if (((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
      ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) return true;
  return (Math.abs(d1) <= 1e-9 && onSegment(cx, cy, dx, dy, ax, ay)) ||
         (Math.abs(d2) <= 1e-9 && onSegment(cx, cy, dx, dy, bx, by)) ||
         (Math.abs(d3) <= 1e-9 && onSegment(ax, ay, bx, by, cx, cy)) ||
         (Math.abs(d4) <= 1e-9 && onSegment(ax, ay, bx, by, dx, dy));
}

function resampleClosedLoop(pts, N) {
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

// Reusable scratch buffers for synchronous buildTrackSpatialIndex() calls
const _spatialDists = new Float64Array(TRACK_N);
const _spatialTmp = new Uint16Array(TRACK_N);
const _spatialDoms = new Int16Array(5);
const _spatialPolyX0 = new Float64Array(128), _spatialPolyY0 = new Float64Array(128);
const _spatialPolyX1 = new Float64Array(128), _spatialPolyY1 = new Float64Array(128);
let _spatialCStart = new Uint32Array(256), _spatialCBuf = new Uint16Array(16384);
let _spatialMStart = new Uint32Array(256), _spatialMList = new Uint16Array(4096), _spatialMRoad = new Uint8Array(256);

// Exact Voronoi pruning for rare high-candidate (>12) cells (e.g. near concave centers of curvature)
function refineRareSpatialCell(cellList, base, count, x0, y0, cx, cy) {
  const x1 = x0 + 16, y1 = y0 + 16;
  let dLen = 0;
  for (let ci = 0; ci < 4; ci++) {
    const qpx = (ci & 1) ? x1 : x0, qpy = (ci & 2) ? y1 : y0;
    let bSq = Infinity, bIdx = cellList[base];
    for (let i = 0; i < count; i++) {
      const idx = cellList[base + i], dx = qpx - cx[idx], dy = qpy - cy[idx], dSq = dx * dx + dy * dy;
      if (dSq < bSq) { bSq = dSq; bIdx = idx; }
    }
    let dup = false;
    for (let di = 0; di < dLen; di++) if (_spatialDoms[di] === bIdx) { dup = true; break; }
    if (!dup) _spatialDoms[dLen++] = bIdx;
  }
  let wIdx = base;
  for (let i = 0; i < count; i++) {
    const idx = cellList[base + i], bxk = cx[idx], byk = cy[idx];
    let dom = false;
    for (let di = 0; di < dLen; di++) {
      const dIdx = _spatialDoms[di];
      if (dIdx === idx) { dom = false; break; }
      const qax = cx[dIdx], qay = cy[dIdx];
      const wx = qax >= bxk ? x0 : x1, wy = qay >= byk ? y0 : y1;
      const dbx = wx - bxk, dby = wy - byk, dax = wx - qax, day = wy - qay;
      if (dbx * dbx + dby * dby > dax * dax + day * day + 1e-7) { dom = true; break; }
    }
    if (!dom) cellList[wIdx++] = idx;
  }
  count = wIdx - base;
  if (count <= 12) return count > 0 ? count : 1;

  // Exact Sutherland-Hodgman half-plane polygon clipping against [x0, x1] x [y0, y1]
  wIdx = base;
  for (let i = 0; i < count; i++) {
    const bIdx = cellList[base + i];
    const bx = cx[bIdx], by = cy[bIdx], bNorm = bx * bx + by * by;
    let px = _spatialPolyX0, py = _spatialPolyY0, nx = _spatialPolyX1, ny = _spatialPolyY1;
    px[0] = x0; py[0] = y0; px[1] = x1; py[1] = y0; px[2] = x1; py[2] = y1; px[3] = x0; py[3] = y1;
    let n = 4;
    for (let j = 0; j < count && n > 0; j++) {
      if (j === i) continue;
      const aIdx = cellList[base + j], ax = cx[aIdx], ay = cy[aIdx];
      const coefX = 2 * (ax - bx), coefY = 2 * (ay - by);
      const rhs = (ax * ax + ay * ay) - bNorm + 1e-7;
      let outN = 0, prevX = px[n - 1], prevY = py[n - 1];
      let prevD = coefX * prevX + coefY * prevY - rhs;
      for (let v = 0; v < n; v++) {
        const curX = px[v], curY = py[v];
        const curD = coefX * curX + coefY * curY - rhs;
        if (curD <= 0) {
          if (prevD > 0) {
            const t = prevD / (prevD - curD);
            nx[outN] = prevX + t * (curX - prevX); ny[outN] = prevY + t * (curY - prevY); outN++;
          }
          nx[outN] = curX; ny[outN] = curY; outN++;
        } else if (prevD <= 0) {
          const t = prevD / (prevD - curD);
          nx[outN] = prevX + t * (curX - prevX); ny[outN] = prevY + t * (curY - prevY); outN++;
        }
        prevX = curX; prevY = curY; prevD = curD;
      }
      n = outN;
      const tmpX = px; px = nx; nx = tmpX;
      const tmpY = py; py = ny; ny = tmpY;
    }
    if (n > 0) cellList[wIdx++] = bIdx;
  }
  return wIdx > base ? wIdx - base : 1;
}

// Exact cell-center distance to candidate track segments against 1-Lipschitz INNER/OUTER thresholds
function evalCellRoadStateEdge(px, py, single, cellList, s, e, cx, cy, segDx, segDy, segInvLenSq, innerThreshSq, outerThreshSq) {
  if (single >= 0) {
    const prevI = single === 0 ? TRACK_N - 1 : single - 1;
    let ax0 = cx[prevI], ay0 = cy[prevI], dx0 = segDx[prevI], dy0 = segDy[prevI], inv0 = segInvLenSq[prevI];
    let t0 = inv0 === 0 ? 0 : ((px - ax0) * dx0 + (py - ay0) * dy0) * inv0;
    if (t0 < 0) t0 = 0; else if (t0 > 1) t0 = 1;
    const ex0 = px - (ax0 + t0 * dx0), ey0 = py - (ay0 + t0 * dy0);
    const dPrevSq = ex0 * ex0 + ey0 * ey0;

    ax0 = cx[single]; ay0 = cy[single]; dx0 = segDx[single]; dy0 = segDy[single]; inv0 = segInvLenSq[single];
    t0 = inv0 === 0 ? 0 : ((px - ax0) * dx0 + (py - ay0) * dy0) * inv0;
    if (t0 < 0) t0 = 0; else if (t0 > 1) t0 = 1;
    const ex1 = px - (ax0 + t0 * dx0), ey1 = py - (ay0 + t0 * dy0);
    const dNextSq = ex1 * ex1 + ey1 * ey1;

    const exactCenterSq = dPrevSq < dNextSq ? dPrevSq : dNextSq;
    if (exactCenterSq <= innerThreshSq) return 1;
    if (exactCenterSq > outerThreshSq) return 2;
    return 0;
  }
  let minSegSq = Infinity, maxSegSq = 0;
  let lastNextIdx = -2, lastNextSq = 0;
  for (let k = s; k < e; k++) {
    const idx = cellList[k];
    const prevI = idx === 0 ? TRACK_N - 1 : idx - 1;
    let dPrevSq;
    if (prevI === lastNextIdx) {
      dPrevSq = lastNextSq;
    } else {
      const ax0 = cx[prevI], ay0 = cy[prevI], dx0 = segDx[prevI], dy0 = segDy[prevI], inv0 = segInvLenSq[prevI];
      let t0 = inv0 === 0 ? 0 : ((px - ax0) * dx0 + (py - ay0) * dy0) * inv0;
      if (t0 < 0) t0 = 0; else if (t0 > 1) t0 = 1;
      const ex0 = px - (ax0 + t0 * dx0), ey0 = py - (ay0 + t0 * dy0);
      dPrevSq = ex0 * ex0 + ey0 * ey0;
    }
    const ax1 = cx[idx], ay1 = cy[idx], dx1 = segDx[idx], dy1 = segDy[idx], inv1 = segInvLenSq[idx];
    let t1 = inv1 === 0 ? 0 : ((px - ax1) * dx1 + (py - ay1) * dy1) * inv1;
    if (t1 < 0) t1 = 0; else if (t1 > 1) t1 = 1;
    const ex1 = px - (ax1 + t1 * dx1), ey1 = py - (ay1 + t1 * dy1);
    const dNextSq = ex1 * ex1 + ey1 * ey1;
    lastNextIdx = idx; lastNextSq = dNextSq;

    const dIdxSq = dPrevSq < dNextSq ? dPrevSq : dNextSq;
    if (dIdxSq < minSegSq) minSegSq = dIdxSq;
    if (dIdxSq > maxSegSq) maxSegSq = dIdxSq;
  }
  if (maxSegSq <= innerThreshSq) return 1;
  if (minSegSq > outerThreshSq) return 2;
  return 0;
}

// Exact Voronoi-pruned 16x16 spatial index in strict row-major layout with triangle-inequality pruning & cellRoadState
function buildTrackSpatialIndex(track, worldW, worldH) {
  const center = track.center, tangents = track.tangents;
  const cx = new Float64Array(TRACK_N), cy = new Float64Array(TRACK_N);
  const segDx = new Float64Array(TRACK_N), segDy = new Float64Array(TRACK_N), segInvLenSq = new Float64Array(TRACK_N);
  const tx = new Float64Array(TRACK_N), ty = new Float64Array(TRACK_N), tang = new Float64Array(TRACK_N);
  const maxCurveAt = new Float64Array(TRACK_N);
  for (let i = 0; i < TRACK_N; i++) {
    cx[i] = center[i].x; cy[i] = center[i].y;
    tx[i] = tangents[i].tx; ty[i] = tangents[i].ty; tang[i] = tangents[i].angle;
  }
  let maxSegLenSq = 0;
  for (let i = 0; i < TRACK_N; i++) {
    const j = (i + 1) % TRACK_N;
    const dx = cx[j] - cx[i], dy = cy[j] - cy[i], lSq = dx * dx + dy * dy;
    segDx[i] = dx; segDy[i] = dy; segInvLenSq[i] = lSq > 0 ? 1 / lSq : 0;
    if (lSq > maxSegLenSq) maxSegLenSq = lSq;
    const a0 = tang[i], a1 = tang[(i + 7) % TRACK_N], a2 = tang[(i + 15) % TRACK_N], a3 = tang[(i + 25) % TRACK_N];
    maxCurveAt[i] = Math.max(Math.abs(normalizeAngle(a1 - a0)), Math.abs(normalizeAngle(a2 - a1)) * 0.9, Math.abs(normalizeAngle(a3 - a2)) * 0.7);
  }

  const R_FINE = 8 * Math.SQRT2;
  const TWO_R_FINE = 2 * R_FINE + 1e-6;
  const TWO_R_MED = 32 * Math.SQRT2 + 1e-6;
  const TWO_R_COARSE = 128 * Math.SQRT2 + 1e-6;
  const INNER_THRESH = ROAD_HALF - R_FINE - 1e-6;
  const INNER_THRESH_SQ = INNER_THRESH > 0 ? INNER_THRESH * INNER_THRESH : -1;
  const OUTER_THRESH = ROAD_HALF + R_FINE + 1e-6;
  const OUTER_THRESH_SQ = OUTER_THRESH * OUTER_THRESH;
  const maxSegHalf = Math.sqrt(maxSegLenSq) * 0.5;
  const fastOffThresh = OUTER_THRESH + maxSegHalf + 1e-6;
  const fastOffThreshSq = fastOffThresh * fastOffThresh;
  const fastOff2Thresh = ROAD_HALF + 16 * Math.SQRT2 + maxSegHalf + 1e-6;
  const fastOff2ThreshSq = fastOff2Thresh * fastOff2Thresh;

  const cols = (worldW >> 4) + 1, rows = (worldH >> 4) + 1;
  const numCells = cols * rows;
  const cCols = Math.ceil(cols / 8), cRows = Math.ceil(rows / 8);
  const mCols = Math.ceil(cols / 2), mRows = Math.ceil(rows / 2);
  const gridMaxX = cols * 16, gridMaxY = rows * 16;

  const cellFast = new Uint16Array(numCells);
  const cellSingle = new Int16Array(numCells);
  const cellRoadState = new Uint8Array(numCells);
  const cellStart = new Uint32Array(numCells + 1);
  let flatCap = numCells * 5, flatLen = 0;
  let cellList = new Uint16Array(flatCap);

  // Level 0: 8x8 coarse blocks (128x128 px) with triangle-inequality + center/4-corner dominance
  if (_spatialCStart.length <= cCols * cRows) _spatialCStart = new Uint32Array(cCols * cRows + 1);
  let cLen = 0;
  for (let cy8 = 0; cy8 < cRows; cy8++) {
    const y0_8 = cy8 * 128, y1_8 = Math.min(gridMaxY, y0_8 + 128), by = (y0_8 + y1_8) * 0.5;
    for (let cx8 = 0; cx8 < cCols; cx8++) {
      _spatialCStart[cy8 * cCols + cx8] = cLen;
      const x0_8 = cx8 * 128, x1_8 = Math.min(gridMaxX, x0_8 + 128), bx = (x0_8 + x1_8) * 0.5;
      let minSq = Infinity, bestI = 0;
      for (let i = 0; i < TRACK_N; i++) {
        const dx = bx - cx[i], dy = by - cy[i], dSq = dx * dx + dy * dy;
        _spatialDists[i] = dSq;
        if (dSq < minSq) { minSq = dSq; bestI = i; }
      }
      const cut = Math.sqrt(minSq) + TWO_R_COARSE, cutSq = cut * cut;
      const ax = cx[bestI], ay = cy[bestI];
      let tLen = 0;
      for (let i = 0; i < TRACK_N; i++) {
        if (_spatialDists[i] > cutSq) continue;
        if (i !== bestI) {
          const bxk = cx[i], byk = cy[i];
          const wx = ax >= bxk ? x0_8 : x1_8, wy = ay >= byk ? y0_8 : y1_8;
          const dbx = wx - bxk, dby = wy - byk, dax = wx - ax, day = wy - ay;
          if (dbx * dbx + dby * dby > dax * dax + day * day + 1e-7) continue;
        }
        _spatialTmp[tLen++] = i;
      }
      if (cLen + tLen > _spatialCBuf.length) {
        const grown = new Uint16Array(_spatialCBuf.length * 2);
        grown.set(_spatialCBuf); _spatialCBuf = grown;
      }
      if (tLen <= 8) {
        for (let i = 0; i < tLen; i++) _spatialCBuf[cLen++] = _spatialTmp[i];
      } else {
        let dLen = 0;
        for (let ci = 0; ci < 4; ci++) {
          const qx = (ci & 1) ? x1_8 : x0_8, qy = (ci & 2) ? y1_8 : y0_8;
          let bSq = Infinity, bIdx = _spatialTmp[0];
          for (let i = 0; i < tLen; i++) {
            const idx = _spatialTmp[i], dx = qx - cx[idx], dy = qy - cy[idx], dSq = dx * dx + dy * dy;
            if (dSq < bSq) { bSq = dSq; bIdx = idx; }
          }
          let dup = false;
          for (let di = 0; di < dLen; di++) if (_spatialDoms[di] === bIdx) { dup = true; break; }
          if (!dup) _spatialDoms[dLen++] = bIdx;
        }
        for (let i = 0; i < tLen; i++) {
          const idx = _spatialTmp[i], bxk = cx[idx], byk = cy[idx];
          let dom = false;
          for (let di = 0; di < dLen; di++) {
            const dIdx = _spatialDoms[di];
            if (dIdx === idx) { dom = false; break; }
            const qax = cx[dIdx], qay = cy[dIdx];
            const wx = qax >= bxk ? x0_8 : x1_8, wy = qay >= byk ? y0_8 : y1_8;
            const dbx = wx - bxk, dby = wy - byk, dax = wx - qax, day = wy - qay;
            if (dbx * dbx + dby * dby > dax * dax + day * day + 1e-7) { dom = true; break; }
          }
          if (!dom) _spatialCBuf[cLen++] = idx;
        }
      }
    }
  }
  _spatialCStart[cCols * cRows] = cLen;

  if (_spatialMStart.length <= mCols) {
    _spatialMStart = new Uint32Array(mCols + 1);
    _spatialMRoad = new Uint8Array(mCols);
  }

  // Level 1 & 2: Stream 2x2 medium-block rows (32x32 px) and emit fine 16x16 cells in strict row-major order
  for (let my = 0; my < mRows; my++) {
    let mLen = 0;
    const y0_2 = my * 32, y1_2 = Math.min(gridMaxY, y0_2 + 32), by2 = (y0_2 + y1_2) * 0.5;
    const cy8 = my >> 2;
    for (let mx = 0; mx < mCols; mx++) {
      _spatialMStart[mx] = mLen;
      const x0_2 = mx * 32, x1_2 = Math.min(gridMaxX, x0_2 + 32), bx2 = (x0_2 + x1_2) * 0.5;
      const cbIdx = cy8 * cCols + (mx >> 2);
      const cs = _spatialCStart[cbIdx], ce = _spatialCStart[cbIdx + 1];
      if (ce - cs === 1) {
        if (mLen + 1 > _spatialMList.length) {
          const grown = new Uint16Array(_spatialMList.length * 2);
          grown.set(_spatialMList); _spatialMList = grown;
        }
        const idx = _spatialCBuf[cs];
        _spatialMList[mLen++] = idx;
        const dx = bx2 - cx[idx], dy = by2 - cy[idx];
        _spatialMRoad[mx] = (dx * dx + dy * dy > fastOff2ThreshSq) ? 2 : 0;
        continue;
      }
      let minSq = Infinity, bestI = _spatialCBuf[cs];
      for (let k = cs; k < ce; k++) {
        const idx = _spatialCBuf[k], dx = bx2 - cx[idx], dy = by2 - cy[idx], dSq = dx * dx + dy * dy;
        _spatialDists[k - cs] = dSq;
        if (dSq < minSq) { minSq = dSq; bestI = idx; }
      }
      _spatialMRoad[mx] = minSq > fastOff2ThreshSq ? 2 : 0;
      const cut = Math.sqrt(minSq) + TWO_R_MED, cutSq = cut * cut;
      if (mLen + (ce - cs) > _spatialMList.length) {
        const grown = new Uint16Array(_spatialMList.length * 2);
        grown.set(_spatialMList); _spatialMList = grown;
      }
      const ax = cx[bestI], ay = cy[bestI];
      for (let k = cs; k < ce; k++) {
        if (_spatialDists[k - cs] > cutSq) continue;
        const idx = _spatialCBuf[k];
        if (idx !== bestI) {
          const bxk = cx[idx], byk = cy[idx];
          const wx = ax >= bxk ? x0_2 : x1_2, wy = ay >= byk ? y0_2 : y1_2;
          const dbx = wx - bxk, dby = wy - byk, dax = wx - ax, day = wy - ay;
          if (dbx * dbx + dby * dby > dax * dax + day * day + 1e-7) continue;
        }
        _spatialMList[mLen++] = idx;
      }
    }
    _spatialMStart[mCols] = mLen;

    const fyEnd = Math.min(rows, my * 2 + 2);
    for (let fy = my * 2; fy < fyEnd; fy++) {
      const y0 = fy * 16, y1 = y0 + 16, py = y0 + 8;
      const rowOff = fy * cols;
      for (let fx = 0; fx < cols; fx++) {
        const x0 = fx * 16, x1 = x0 + 16, px = x0 + 8;
        const cellIdx = rowOff + fx;
        cellStart[cellIdx] = flatLen;
        const mx = fx >> 1;
        const ms = _spatialMStart[mx], me = _spatialMStart[mx + 1];
        const mCnt = me - ms;
        const mR = _spatialMRoad[mx];

        if (mR === 2 && mCnt <= 6) {
          if (mCnt === 1) {
            const single = _spatialMList[ms];
            cellSingle[cellIdx] = single;
            cellRoadState[cellIdx] = 2;
            cellFast[cellIdx] = (2 << 9) | single;
          } else {
            if (flatLen + mCnt > flatCap) {
              flatCap *= 2;
              const grown = new Uint16Array(flatCap);
              grown.set(cellList); cellList = grown;
            }
            for (let k = ms; k < me; k++) cellList[flatLen++] = _spatialMList[k];
            cellSingle[cellIdx] = -1;
            cellRoadState[cellIdx] = 2;
          }
          continue;
        }

        let single = -1, minSq = Infinity, maxCandSq = 0;
        if (mCnt === 1) {
          single = _spatialMList[ms];
          cellSingle[cellIdx] = single;
          const dx = px - cx[single], dy = py - cy[single];
          minSq = dx * dx + dy * dy; maxCandSq = minSq;
        } else {
          let bestI = _spatialMList[ms];
          for (let k = ms; k < me; k++) {
            const idx = _spatialMList[k], dx = px - cx[idx], dy = py - cy[idx], dSq = dx * dx + dy * dy;
            _spatialDists[k - ms] = dSq;
            if (dSq < minSq) { minSq = dSq; bestI = idx; }
          }
          const cut = Math.sqrt(minSq) + TWO_R_FINE, cutSq = cut * cut;
          if (flatLen + mCnt > flatCap) {
            flatCap *= 2;
            const grown = new Uint16Array(flatCap);
            grown.set(cellList); cellList = grown;
          }
          if (mCnt <= 6) {
            for (let k = ms; k < me; k++) {
              const dSq = _spatialDists[k - ms];
              if (dSq <= cutSq) {
                cellList[flatLen++] = _spatialMList[k];
                if (dSq > maxCandSq) maxCandSq = dSq;
              }
            }
          } else {
            const ax = cx[bestI], ay = cy[bestI];
            for (let k = ms; k < me; k++) {
              const dSq = _spatialDists[k - ms];
              if (dSq > cutSq) continue;
              const idx = _spatialMList[k];
              if (idx !== bestI) {
                const bxk = cx[idx], byk = cy[idx];
                const wx = ax >= bxk ? x0 : x1, wy = ay >= byk ? y0 : y1;
                const dbx = wx - bxk, dby = wy - byk, dax = wx - ax, day = wy - ay;
                if (dbx * dbx + dby * dby > dax * dax + day * day + 1e-7) continue;
              }
              cellList[flatLen++] = idx;
              if (dSq > maxCandSq) maxCandSq = dSq;
            }
          }
          let count = flatLen - cellStart[cellIdx];
          if (count > 12) {
            count = refineRareSpatialCell(cellList, cellStart[cellIdx], count, x0, y0, cx, cy);
            flatLen = cellStart[cellIdx] + count;
          }
          if (count === 1) {
            single = cellList[cellStart[cellIdx]];
            cellSingle[cellIdx] = single;
            flatLen = cellStart[cellIdx];
          } else {
            cellSingle[cellIdx] = -1;
          }
        }

        let roadState = mR;
        if (roadState === 0) {
          if (minSq > fastOffThreshSq) roadState = 2;
          else if (maxCandSq <= INNER_THRESH_SQ) roadState = 1;
          else roadState = evalCellRoadStateEdge(px, py, single, cellList, cellStart[cellIdx], flatLen, cx, cy, segDx, segDy, segInvLenSq, INNER_THRESH_SQ, OUTER_THRESH_SQ);
        }
        cellRoadState[cellIdx] = roadState;
        if (single >= 0 && roadState !== 0) {
          cellFast[cellIdx] = (roadState << 9) | single;
        }
      }
    }
  }
  cellStart[numCells] = flatLen;
  track._spatial = {
    cx, cy, segDx, segDy, segInvLenSq, tx, ty, tang, maxCurveAt,
    cols, rows, cellFast, cellSingle, cellRoadState, cellStart, cellList: cellList.subarray(0, flatLen)
  };
}

function buildAndValidateTrackForWorld(rawPoints, worldW, worldH) {
  if (!Array.isArray(rawPoints) || rawPoints.length < 6) {
    return { ok: false, errors: ['Nakreslená trať obsahuje příliš málo bodů.'] };
  }
  if (rawPoints.length > MAX_TRACK_RAW_POINTS) {
    return { ok: false, errors: [`Nakreslená trať obsahuje příliš mnoho bodů (maximum je ${MAX_TRACK_RAW_POINTS}).`] };
  }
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
  if (cleaned.length < 4) return { ok: false, errors: ['Trať je příliš krátká (minimum je 700 m).'] };

  const resampled = resampleClosedLoop(cleaned, TRACK_N);
  if (resampled.points.length !== TRACK_N || resampled.length < 100) {
    return { ok: false, errors: [`Trať je příliš krátká (${Math.round(resampled.length)} m, minimum je ${MIN_TRACK_LENGTH} m).`] };
  }

  let sx = new Float64Array(TRACK_N), sy = new Float64Array(TRACK_N);
  let nxB = new Float64Array(TRACK_N), nyB = new Float64Array(TRACK_N);
  for (let i = 0; i < TRACK_N; i++) { sx[i] = resampled.points[i].x; sy[i] = resampled.points[i].y; }
  const loX = ROAD_HALF + 6, hiX = worldW - ROAD_HALF - 6, loY = ROAD_HALF + 6, hiY = worldH - ROAD_HALF - 6;
  for (let pass = 0; pass < 10; pass++) {
    for (let i = 0; i < TRACK_N; i++) {
      const i0 = (i + 358) % 360, i1 = (i + 359) % 360, i3 = (i + 1) % 360, i4 = (i + 2) % 360;
      const vx = 0.1 * sx[i0] + 0.225 * sx[i1] + 0.35 * sx[i] + 0.225 * sx[i3] + 0.1 * sx[i4];
      const vy = 0.1 * sy[i0] + 0.225 * sy[i1] + 0.35 * sy[i] + 0.225 * sy[i3] + 0.1 * sy[i4];
      nxB[i] = vx < loX ? loX : (vx > hiX ? hiX : vx);
      nyB[i] = vy < loY ? loY : (vy > hiY ? hiY : vy);
    }
    let t = sx; sx = nxB; nxB = t; t = sy; sy = nyB; nyB = t;
  }

  const smoothPts = new Array(TRACK_N);
  for (let i = 0; i < TRACK_N; i++) smoothPts[i] = { x: sx[i], y: sy[i] };
  const finalResampled = resampleClosedLoop(smoothPts, TRACK_N);
  if (finalResampled.points.length !== TRACK_N || finalResampled.length < 1e-3) {
    return { ok: false, errors: [`Trať je příliš krátká (${Math.round(finalResampled.length)} m, minimum je ${MIN_TRACK_LENGTH} m).`] };
  }
  const center = finalResampled.points, totalLength = finalResampled.length;
  const arcAt = new Float64Array(TRACK_N + 1);
  for (let i = 0; i < TRACK_N; i++) {
    const p1 = center[i], p2 = center[(i + 1) % TRACK_N];
    arcAt[i + 1] = arcAt[i] + Math.sqrt((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2);
  }

  const errors = [];
  if (totalLength < MIN_TRACK_LENGTH) {
    errors.push(`Trať je příliš krátká (${Math.round(totalLength)} m, minimum je ${MIN_TRACK_LENGTH} m).`);
  }

  let crossesSelf = false, tooClose = false;
  const minArcSep = Math.max(MIN_SELF_DIST * 1.65, 165);
  const gCols = (worldW >> 7) + 3, gRows = (worldH >> 7) + 3;
  const head = new Int32Array(gCols * gRows).fill(-1);
  let nodeCap = TRACK_N * 4;
  let nextNode = new Int32Array(nodeCap), nodeSeg = new Int16Array(nodeCap);
  const seen = new Int16Array(TRACK_N).fill(-1);
  let ptr = 0;

  for (let j = 0; j < TRACK_N; j++) {
    const b1 = center[j], b2 = center[(j + 1) % TRACK_N];
    const minBx = b1.x < b2.x ? b1.x : b2.x, maxBx = b1.x > b2.x ? b1.x : b2.x;
    const minBy = b1.y < b2.y ? b1.y : b2.y, maxBy = b1.y > b2.y ? b1.y : b2.y;
    const cx0 = Math.max(0, (minBx - MIN_SELF_DIST) >> 7), cx1 = Math.min(gCols - 1, (maxBx + MIN_SELF_DIST) >> 7);
    const cy0 = Math.max(0, (minBy - MIN_SELF_DIST) >> 7), cy1 = Math.min(gRows - 1, (maxBy + MIN_SELF_DIST) >> 7);

    for (let gy = cy0; gy <= cy1; gy++) {
      for (let gx = cx0; gx <= cx1; gx++) {
        for (let e = head[gy * gCols + gx]; e !== -1; e = nextNode[e]) {
          const i = nodeSeg[e];
          if (seen[i] === j || j - i < 2 || (i === 0 && j === TRACK_N - 1)) continue;
          seen[i] = j;
          const a1 = center[i], a2 = center[(i + 1) % TRACK_N];
          if (!crossesSelf && segmentsIntersect(a1, a2, b1, b2)) crossesSelf = true;
          if (!tooClose) {
            const dArc = arcAt[j] - arcAt[i];
            const loopArc = dArc <= totalLength - dArc ? dArc : totalLength - dArc;
            if (loopArc >= minArcSep) {
              const dSq = Math.min(
                (a1.x - b1.x) ** 2 + (a1.y - b1.y) ** 2,
                distPointToSegmentSq(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y),
                distPointToSegmentSq(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y)
              );
              if (dSq < MIN_SELF_DIST_SQ) tooClose = true;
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
          const nextGrown = new Int32Array(nodeCap);
          nextGrown.set(nextNode);
          nextNode = nextGrown;
          const segGrown = new Int16Array(nodeCap);
          segGrown.set(nodeSeg);
          nodeSeg = segGrown;
        }
        nodeSeg[ptr] = j; nextNode[ptr] = head[cell]; head[cell] = ptr++;
      }
    }
  }

  if (crossesSelf) errors.push('Trať kříží sama sebe. Nakresli okruh bez křížení.');
  if (tooClose) errors.push(`Části trati jsou příliš blízko u sebe (překryv silnice, minimum je ${MIN_SELF_DIST} m).`);
  if (errors.length > 0) return { ok: false, errors };

  const left = new Array(TRACK_N), right = new Array(TRACK_N), tangents = new Array(TRACK_N), roundedCenter = new Array(TRACK_N);
  for (let i = 0; i < TRACK_N; i++) {
    const c = center[i], pPrev = center[(i + 359) % 360], pNext = center[(i + 1) % 360];
    const dx = pNext.x - pPrev.x, dy = pNext.y - pPrev.y, len = Math.sqrt(dx * dx + dy * dy) || 1;
    const ux = dx / len, uy = dy / len;
    roundedCenter[i] = { x: Math.round(c.x * 10) / 10, y: Math.round(c.y * 10) / 10 };
    tangents[i] = { tx: ux, ty: uy, angle: Math.atan2(uy, ux) };
    left[i] = { x: Math.round((c.x - uy * ROAD_HALF) * 10) / 10, y: Math.round((c.y + ux * ROAD_HALF) * 10) / 10 };
    right[i] = { x: Math.round((c.x + uy * ROAD_HALF) * 10) / 10, y: Math.round((c.y - ux * ROAD_HALF) * 10) / 10 };
  }
  return { ok: true, track: { center: roundedCenter, left, right, tangents, length: Math.round(totalLength * 10) / 10 } };
}

const PRESET_TRACK_CACHE = new Map();

function getCachedPresetTrack(presetKey, sizeKey) {
  if (!isValidPresetKey(presetKey) || !isValidMapSize(sizeKey)) {
    return { ok: false, errors: ['Neznámý přednastavený okruh.'] };
  }
  const cacheKey = `${presetKey}:${sizeKey}`;
  const cached = PRESET_TRACK_CACHE.get(cacheKey);
  if (cached) return { ok: true, track: cached };
  const { w, h } = MAP_SIZES[sizeKey];
  const built = buildAndValidateTrackForWorld(buildPresetTrackPoints(presetKey, w, h), w, h);
  if (built.ok) {
    Object.freeze(built.track.center);
    Object.freeze(built.track.left);
    Object.freeze(built.track.right);
    Object.freeze(built.track.tangents);
    PRESET_TRACK_CACHE.set(cacheKey, built.track);
  }
  return built;
}

function clearPresetTrackCache() {
  PRESET_TRACK_CACHE.clear();
}

function compareCars(a, b) {
  if (a.finished !== b.finished) return a.finished ? -1 : 1;
  if (a.finished) return (a.elapsed - b.elapsed) || (a.id - b.id);
  const aAct = !a.eliminated && !a.exploded, bAct = !b.eliminated && !b.exploded;
  if (aAct !== bAct) return aAct ? -1 : 1;
  if (!aAct) {
    if (a.exploded !== b.exploded) return a.exploded ? -1 : 1;
    return ((a.exploded ? b.explosionOrder - a.explosionOrder : b.eliminationOrder - a.eliminationOrder)) || (a.id - b.id);
  }
  return (Math.round(b.progress * 100) - Math.round(a.progress * 100)) || (a.id - b.id);
}

function getLateralOffsets(count) {
  return count === 2 ? [-16, 16] : count === 3 ? [-30, 0, 30] : count >= 4 ? [-42, -14, 14, 42] : [0];
}

function isCarActive(car) {
  return Boolean(car) && !car.finished && !car.eliminated && !car.exploded;
}

function fastSegDistSq(sp, segI, px, py) {
  const ax = sp.cx[segI], ay = sp.cy[segI], dx = sp.segDx[segI], dy = sp.segDy[segI], inv = sp.segInvLenSq[segI];
  if (inv === 0) return (px - ax) ** 2 + (py - ay) ** 2;
  let t = ((px - ax) * dx + (py - ay) * dy) * inv;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  return (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2;
}

function pickCarModelColor(modelId, fallbackIdx, usedColors) {
  const m = CAR_MODEL_MAP[modelId];
  const preferred = m ? m.color : PLAYER_COLORS[fallbackIdx % PLAYER_COLORS.length];
  if (!usedColors || !usedColors.has(preferred)) return preferred;
  return PLAYER_COLORS.find(c => !usedColors.has(c)) || PLAYER_COLORS[fallbackIdx % PLAYER_COLORS.length];
}

function createGameEngine(options) {
  const onPhaseChange = options && typeof options.onPhaseChange === 'function' ? options.onPhaseChange : null;
  const unjoinedTimeoutMs = options && Number.isFinite(options.wsUnjoinedTimeoutMs) && options.wsUnjoinedTimeoutMs > 0
    ? options.wsUnjoinedTimeoutMs
    : WS_UNJOINED_TIMEOUT_MS;
  const stateBackpressureBytes = options && Number.isFinite(options.wsStateBackpressureBytes) && options.wsStateBackpressureBytes >= 0
    ? options.wsStateBackpressureBytes
    : WS_STATE_BACKPRESSURE_BYTES;
  const maxSpectators = options && Number.isFinite(options.maxSpectators) && options.maxSpectators >= 0
    ? Math.floor(options.maxSpectators)
    : MAX_SPECTATORS;
  const unjoinedTimers = new Set();
  let worldW = 1600, worldH = 900, nextPlayerId = 1;
  let players = [], spectators = [], openWsList = [];
  let botCountTarget = 3, botDifficulty = 'medium', gameMode = 'time', gameSpeed = 'normal', gameWeather = 'sunny', gameBiome = 'europe', mapSize = 'standard';
  const QUAL_PAUSE_MS = 6000;
  const KNOCKOUT_FINISH_BEAT_MS = 1200;
  const KNOCKOUT_FINISH_BEAT_SEC = KNOCKOUT_FINISH_BEAT_MS / 1000;
  let qualifyingEnabled = false, isQualifyingRace = false, qualifyingOrder = null, qualTimer = null, qualPauseEndAt = 0;
  let finishBeatTimer = null, finishBeatRemainingSec = 0;
  let gamePhase = 'lobby', hostEditingTrack = false, trackData = null, activeTrackSource = { type: 'preset', key: DEFAULT_PRESET_KEY }, countdownT = 0, raceTime = 0;
  let currentEliminationLap = 1, explosionOrderCounter = 0, eliminationOrderCounter = 0, lastResults = [], lastQualResults = [];
  let lastBroadcastPhase = null, countdownSnapshotSent = false, lastCountdownLight = -1, lastCountdownCeil = -1;
  let forceFullStateBroadcast = false;
  let hostGrace = null;
  let hostHandoffSeq = 0;
  let lastHostHandoff = null;
  const frozenBroadcastIds = new Set();
  const pendingCollisions = new Map();
  const lastCollisionEmitAt = new Map();
  const pendingExplosions = [];

  function resetBroadcastTracking() {
    lastBroadcastPhase = null;
    countdownSnapshotSent = false;
    lastCountdownLight = -1;
    lastCountdownCeil = -1;
    forceFullStateBroadcast = false;
    frozenBroadcastIds.clear();
    pendingCollisions.clear();
    lastCollisionEmitAt.clear();
    pendingExplosions.length = 0;
    for (let i = 0; i < players.length; i++) {
      if (players[i] && players[i].ws) players[i].ws.needsFullState = false;
    }
    for (let i = 0; i < spectators.length; i++) {
      if (spectators[i] && spectators[i].ws) spectators[i].ws.needsFullState = false;
    }
  }

  function clearFinishBeatTimer() {
    if (finishBeatTimer) { clearTimeout(finishBeatTimer); finishBeatTimer = null; }
    finishBeatRemainingSec = 0;
  }

  function setGamePhase(nextPhase) {
    if (gamePhase === nextPhase) return;
    const prevPhase = gamePhase;
    gamePhase = nextPhase;
    if (nextPhase !== 'race') clearFinishBeatTimer();
    if (nextPhase === 'lobby' || nextPhase === 'qualPause') resetBroadcastTracking();
    if (onPhaseChange) onPhaseChange(nextPhase, prevPhase);
  }

  const rankScratch = new Array(8), activeScratch = new Array(8);
  let rankLen = 0;

  function pruneClosedSpectators() {
    if (spectators.length === 0) return;
    spectators = spectators.filter(s => s && s.ws && s.ws.readyState === WebSocket.OPEN);
  }

  function getQueuedSpectators() {
    const queued = [];
    for (let i = 0; i < spectators.length; i++) {
      const s = spectators[i];
      if (s && s.queued && s.ws && s.ws.readyState === WebSocket.OPEN) queued.push(s);
    }
    return queued;
  }

  function rebalanceSpectatorQueue() {
    pruneClosedSpectators();
    const humanCount = players.filter(p => !p.isBot).length;
    let queuedCount = 0;
    for (let i = 0; i < spectators.length; i++) {
      if (spectators[i].queued) queuedCount++;
    }
    const changed = new Set();
    for (let i = 0; i < spectators.length && (humanCount + queuedCount) < 8; i++) {
      if (!spectators[i].queued) {
        spectators[i].queued = true;
        queuedCount++;
        changed.add(spectators[i]);
      }
    }
    let pos = 0;
    for (let i = 0; i < spectators.length; i++) {
      const s = spectators[i];
      const nextPos = s.queued ? ++pos : null;
      if (changed.has(s) || s.lastSentQueuePosition !== nextPos) {
        s.lastSentQueuePosition = nextPos;
        sendTo(s.ws, {
          type: 'spectatorStatus',
          queued: s.queued,
          queuePosition: nextPos,
          roomFull: !s.queued,
          phase: gamePhase,
          spectatorCount: spectators.length,
          queuedCount
        });
      }
    }
  }

  function removeSpectator(targetSpec) {
    if (!targetSpec) return;
    const prevLen = spectators.length;
    spectators = spectators.filter(s => s.id !== targetSpec.id);
    if (spectators.length !== prevLen) {
      rebalanceSpectatorQueue();
      refreshOpenWs();
    }
  }

  function promoteQueuedSpectators() {
    pruneClosedSpectators();
    if (spectators.length === 0) return 0;
    const ordered = spectators.filter(s => s.queued).concat(spectators.filter(s => !s.queued));
    const remainingSpectators = [];
    let promotedCount = 0;
    for (let i = 0; i < ordered.length; i++) {
      const spec = ordered[i];
      const humanPlayers = players.filter(p => !p.isBot);
      if (humanPlayers.length >= 8) {
        spec.queued = false;
        spec.lastSentQueuePosition = null;
        remainingSpectators.push(spec);
        continue;
      }
      const usedModels = new Set(humanPlayers.map(p => p.carModel));
      const usedHumanColors = new Set(humanPlayers.map(p => p.color));
      const requestedModel = typeof spec.carModel === 'string' && VALID_CAR_MODELS.includes(spec.carModel) ? spec.carModel : null;
      const carModel = requestedModel || (CAR_MODELS.find(m => !usedModels.has(m.id)) || CAR_MODELS[humanPlayers.length % CAR_MODELS.length]).id;
      const color = pickCarModelColor(carModel, humanPlayers.length, usedHumanColors);
      const hasConnectedHost = players.some(p => isConnectedHuman(p) && p.isHost);
      const shouldBeHost = !hasConnectedHost;
      if (shouldBeHost) {
        hostEditingTrack = false;
        for (const p of players) p.isHost = false;
      }
      const newPlayer = {
        id: nextPlayerId++,
        name: spec.name,
        color,
        carModel,
        isHost: shouldBeHost,
        isBot: false,
        ws: spec.ws,
        car: null,
        inputHeading: 0,
        inputGas: false,
        sessionToken: spec.sessionToken,
        reconnectTimer: null,
        disconnectedAt: null
      };
      players.push(newPlayer);
      if (typeof spec.onPromoted === 'function') spec.onPromoted(newPlayer);
      sendTo(newPlayer.ws, {
        type: 'welcome',
        id: newPlayer.id,
        isHost: newPlayer.isHost,
        color: newPlayer.color,
        carModel: newPlayer.carModel,
        name: newPlayer.name,
        sessionToken: newPlayer.sessionToken,
        promoted: true
      });
      if (trackData) sendRaw(newPlayer.ws, getTrackMsgJson(trackData));
      promotedCount++;
    }
    spectators = remainingSpectators;
    const totalHumans = players.filter(p => !p.isBot).length;
    if (totalHumans + botCountTarget > 8) {
      botCountTarget = Math.max(0, 8 - totalHumans);
    }
    for (let i = 0; i < spectators.length; i++) {
      sendTo(spectators[i].ws, {
        type: 'spectatorStatus',
        queued: false,
        queuePosition: null,
        roomFull: true,
        phase: gamePhase,
        spectatorCount: spectators.length,
        queuedCount: 0
      });
    }
    refreshOpenWs();
    return promotedCount;
  }

  function refreshOpenWs() {
    openWsList.length = 0;
    for (let i = 0; i < players.length; i++) {
      const ws = players[i].ws;
      if (ws && ws.readyState === WebSocket.OPEN) openWsList.push(ws);
    }
    for (let i = 0; i < spectators.length; i++) {
      const ws = spectators[i].ws;
      if (ws && ws.readyState === WebSocket.OPEN) openWsList.push(ws);
    }
  }

  function clearQualTimer() {
    if (qualTimer) { clearTimeout(qualTimer); qualTimer = null; }
    qualPauseEndAt = 0;
  }

  function clearHostGraceTimer() {
    if (hostGrace && hostGrace.timer) {
      clearTimeout(hostGrace.timer);
    }
    hostGrace = null;
  }

  function isHostInGrace(playerId) {
    return Boolean(hostGrace && hostGrace.hostId === playerId);
  }

  function getHostReconnectingPayload() {
    if (!hostGrace) return null;
    const remainingMs = Math.max(0, hostGrace.expiresAt - Date.now());
    return {
      hostId: hostGrace.hostId,
      hostName: hostGrace.hostName,
      remainingSec: Math.max(0, Math.ceil(remainingMs / 1000)),
      totalSec: Math.max(1, Math.round(hostGrace.totalMs / 1000))
    };
  }

  function clearAllReconnectTimers() {
    clearHostGraceTimer();
    for (const p of players) {
      if (p.reconnectTimer) { clearTimeout(p.reconnectTimer); p.reconnectTimer = null; }
    }
  }

  function clearAllUnjoinedTimers() {
    for (const t of unjoinedTimers) clearTimeout(t);
    unjoinedTimers.clear();
  }

  function getActivePreset() {
    return activeTrackSource && activeTrackSource.type === 'preset' ? activeTrackSource.key : null;
  }

  function sanitizeTrackMeta(rawMeta, fallbackOwnerName = null) {
    const meta = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
    const trackId = typeof meta.id === 'string' && meta.id.trim()
      ? meta.id.trim().slice(0, 64)
      : null;
    const name = typeof meta.name === 'string' && meta.name.trim()
      ? Array.from(meta.name.trim()).slice(0, 30).join('')
      : null;
    const ownerRaw = typeof meta.ownerName === 'string' && meta.ownerName.trim()
      ? meta.ownerName.trim()
      : (typeof fallbackOwnerName === 'string' && fallbackOwnerName.trim() ? fallbackOwnerName.trim() : '');
    const ownerName = ownerRaw ? Array.from(ownerRaw).slice(0, 20).join('') : null;
    return { trackId, name, ownerName };
  }

  function getActiveTrackMeta() {
    if (!trackData || !activeTrackSource) return null;
    if (activeTrackSource.type === 'preset') {
      return {
        id: null,
        name: PRESET_LABELS[activeTrackSource.key] || activeTrackSource.key,
        ownerName: 'F1 Okruh',
        presetKey: activeTrackSource.key
      };
    }
    if (activeTrackSource.type === 'custom') {
      return {
        id: activeTrackSource.trackId || null,
        name: activeTrackSource.name || 'Vlastní trať',
        ownerName: activeTrackSource.ownerName || null,
        presetKey: null
      };
    }
    return null;
  }

  function ensureSpatial() {
    if (trackData && !trackData._spatial) buildTrackSpatialIndex(trackData, worldW, worldH);
    return trackData ? trackData._spatial : null;
  }

  function buildAndValidateTrack(rawPoints) {
    return buildAndValidateTrackForWorld(rawPoints, worldW, worldH);
  }

  {
    const initialPreset = getCachedPresetTrack(DEFAULT_PRESET_KEY, mapSize);
    if (initialPreset.ok) {
      trackData = initialPreset.track;
    } else {
      activeTrackSource = null;
    }
  }

  function nearestTrackIdx(x, y) {
    if (!trackData || !trackData.center) return 0;
    const sp = trackData._spatial || ensureSpatial();
    if (x < 0 || x > worldW || y < 0 || y > worldH) {
      let best = 0, bestSq = Infinity;
      for (let i = 0; i < 360; i++) {
        const dx = x - sp.cx[i], dy = y - sp.cy[i], dSq = dx * dx + dy * dy;
        if (dSq < bestSq) { bestSq = dSq; best = i; }
      }
      return best;
    }
    const cellIdx = (y >> 4) * sp.cols + (x >> 4);
    const single = sp.cellSingle[cellIdx];
    if (single >= 0) return single;
    const s = sp.cellStart[cellIdx], e = sp.cellStart[cellIdx + 1], list = sp.cellList;
    let best = list[s], bestSq = Infinity;
    for (let k = s; k < e; k++) {
      const idx = list[k], dx = x - sp.cx[idx], dy = y - sp.cy[idx], dSq = dx * dx + dy * dy;
      if (dSq < bestSq) { bestSq = dSq; best = idx; }
    }
    return best;
  }

  function findNearestTrackPoint(x, y) {
    if (!trackData || !trackData.center) return { idx: 0, dist: 0 };
    const sp = trackData._spatial || ensureSpatial();
    const bestIdx = nearestTrackIdx(x, y);
    const bestDistSq = (x - sp.cx[bestIdx]) ** 2 + (y - sp.cy[bestIdx]) ** 2;
    const prevIdx = bestIdx === 0 ? 359 : bestIdx - 1;
    const dPrevSq = fastSegDistSq(sp, prevIdx, x, y);
    const dNextSq = fastSegDistSq(sp, bestIdx, x, y);
    const mSq = bestDistSq < dPrevSq ? (bestDistSq < dNextSq ? bestDistSq : dNextSq) : (dPrevSq < dNextSq ? dPrevSq : dNextSq);
    return { idx: bestIdx, dist: Math.sqrt(mSq) };
  }

  function updateCarTrackPosition(c, sp) {
    const x = c.x, y = c.y;
    const fx = x <= 0 ? 0 : (x >= worldW ? sp.cols - 1 : (x >> 4));
    const fy = y <= 0 ? 0 : (y >= worldH ? sp.rows - 1 : (y >> 4));
    const cellIdx = fy * sp.cols + fx;
    const fast = sp.cellFast[cellIdx];
    if (fast !== 0) {
      c.trackIdx = fast & 511;
      c.off = (fast >> 9) === 2;
      return;
    }
    let bestIdx = sp.cellSingle[cellIdx];
    let bestDistSq;
    if (bestIdx >= 0) {
      const dx = x - sp.cx[bestIdx], dy = y - sp.cy[bestIdx];
      bestDistSq = dx * dx + dy * dy;
    } else {
      const s = sp.cellStart[cellIdx], e = sp.cellStart[cellIdx + 1], list = sp.cellList;
      bestIdx = list[s]; bestDistSq = Infinity;
      for (let k = s; k < e; k++) {
        const idx = list[k], dx = x - sp.cx[idx], dy = y - sp.cy[idx], dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) { bestDistSq = dSq; bestIdx = idx; }
      }
    }
    c.trackIdx = bestIdx;
    const roadState = sp.cellRoadState[cellIdx];
    if (roadState !== 0) {
      c.off = roadState === 2;
      return;
    }
    if (bestDistSq <= ROAD_HALF_SQ) { c.off = false; return; }
    const prevIdx = bestIdx === 0 ? 359 : bestIdx - 1;
    if (fastSegDistSq(sp, prevIdx, x, y) <= ROAD_HALF_SQ) { c.off = false; return; }
    c.off = fastSegDistSq(sp, bestIdx, x, y) > ROAD_HALF_SQ;
  }

  function hasCrossedStartLinePlane(x, y) {
    const c0 = trackData.center[0], t0 = trackData.tangents[0];
    return (x - c0.x) * t0.tx + (y - c0.y) * t0.ty >= 0;
  }

  function snapCarToFinishLine(car) {
    const c0 = trackData.center[0], t0 = trackData.tangents[0], nx = -t0.ty, ny = t0.tx;
    const lat = Math.max(-(ROAD_HALF - 10), Math.min(ROAD_HALF - 10, (car.x - c0.x) * nx + (car.y - c0.y) * ny));
    car.x = c0.x + nx * lat + t0.tx * 4;
    car.y = c0.y + ny * lat + t0.ty * 4;
  }

  function getBotProfileForIndex(slotIdx) {
    const tier = botDifficulty === 'mixed' ? MIXED_TIERS[slotIdx % MIXED_TIERS.length] : (BOT_DIFFICULTY_PROFILES[botDifficulty] ? botDifficulty : 'medium');
    return { ...BOT_DIFFICULTY_PROFILES[tier], tier };
  }

  function syncBots() {
    const humans = players.filter(p => !p.isBot);
    if (humans.length === 0) { clearAllReconnectTimers(); lastHostHandoff = null; players = []; refreshOpenWs(); return; }
    const actualBotCount = Math.max(0, Math.min(botCountTarget, 8 - humans.length));
    const existingBots = players.filter(p => p.isBot);
    const usedModels = new Set(humans.map(h => h.carModel || 'f1'));
    const usedColors = new Set(humans.map(h => h.color));
    const usedNames = new Set(humans.map(h => h.name));
    const newBots = [];
    for (let i = 0; i < actualBotCount; i++) {
      let bot = existingBots[i];
      if (!bot) {
        const modelObj = CAR_MODELS.find(m => !usedModels.has(m.id)) || CAR_MODELS[(humans.length + i) % CAR_MODELS.length];
        const color = !usedColors.has(modelObj.color) ? modelObj.color : (PLAYER_COLORS.find(c => !usedColors.has(c)) || PLAYER_COLORS[(humans.length + i) % 8]);
        const name = BOT_DRIVER_NAMES.find(n => !usedNames.has(n)) || `Pilot ${i + 1}`;
        bot = {
          id: nextPlayerId++, name, color, carModel: modelObj.id, isHost: false, isBot: true,
          botSlotIdx: i, botProfile: getBotProfileForIndex(i),
          botLaneOffset: (i % 2 === 0 ? -1 : 1) * (6 + (i % 3) * 4),
          ws: null, car: null, inputHeading: 0, inputGas: false
        };
      } else {
        bot.botSlotIdx = i;
        bot.botProfile = getBotProfileForIndex(i);
        if (!bot.carModel || !CAR_MODEL_MAP[bot.carModel] || usedModels.has(bot.carModel)) {
          const modelObj = CAR_MODELS.find(m => !usedModels.has(m.id)) || CAR_MODELS[(humans.length + i) % CAR_MODELS.length];
          bot.carModel = modelObj.id;
          if (!usedColors.has(modelObj.color)) bot.color = modelObj.color;
        }
        if (usedColors.has(bot.color)) bot.color = PLAYER_COLORS.find(c => !usedColors.has(c)) || PLAYER_COLORS[(humans.length + i) % 8];
        if (usedNames.has(bot.name)) bot.name = BOT_DRIVER_NAMES.find(n => !usedNames.has(n)) || `Pilot ${i + 1}`;
      }
      usedModels.add(bot.carModel);
      usedColors.add(bot.color);
      usedNames.add(bot.name);
      newBots.push(bot);
    }
    players = humans.concat(newBots);
    refreshOpenWs();
  }

  function broadcastRaw(jsonStr) {
    for (let i = 0; i < openWsList.length; i++) {
      if (openWsList[i].readyState === WebSocket.OPEN) openWsList[i].send(jsonStr);
    }
  }

  function broadcastFullStateRaw(jsonStr) {
    for (let i = 0; i < openWsList.length; i++) {
      const ws = openWsList[i];
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(jsonStr);
        ws.needsFullState = false;
      }
    }
  }

  function broadcastRaceState(tickJson) {
    let recoveryJson = null;
    for (let i = 0; i < openWsList.length; i++) {
      const ws = openWsList[i];
      if (ws.readyState !== WebSocket.OPEN) continue;
      if ((ws.bufferedAmount || 0) > stateBackpressureBytes) {
        ws.needsFullState = true;
        continue;
      }
      if (ws.needsFullState) {
        if (recoveryJson === null) recoveryJson = buildFullStateJson();
        ws.send(recoveryJson);
        ws.needsFullState = false;
      } else {
        ws.send(tickJson);
      }
    }
  }

  function broadcast(msgObj) {
    refreshOpenWs();
    if (openWsList.length > 0) broadcastRaw(JSON.stringify(msgObj));
  }

  function sendRaw(ws, jsonStr) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(jsonStr);
  }

  function sendTo(ws, msgObj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msgObj));
  }

  function getTrackMsgJson(track, reconnected = false) {
    if (!track._trackMsgJson) {
      const center = track.center;
      const n = center.length;
      const c = new Array(n * 2);
      for (let i = 0; i < n; i++) {
        c[i * 2] = center[i].x;
        c[i * 2 + 1] = center[i].y;
      }
      track._trackMsgJson = JSON.stringify({ type: 'track', c, length: track.length });
    }
    if (reconnected) {
      if (!track._trackReconnectMsgJson) {
        track._trackReconnectMsgJson = `${track._trackMsgJson.slice(0, -1)},"reconnected":true}`;
      }
      return track._trackReconnectMsgJson;
    }
    return track._trackMsgJson;
  }

  function buildRaceMetaPayload() {
    return {
      type: 'raceMeta',
      mode: gameMode,
      speed: gameSpeed,
      weather: gameWeather,
      biome: gameBiome,
      isQualifying: isQualifyingRace,
      lapsTarget: isQualifyingRace ? 1 : TOTAL_LAPS,
      mapSize,
      worldW,
      worldH,
      players: players.map(p => ({ id: p.id, name: p.name, color: p.color, carModel: p.carModel || 'f1', isBot: Boolean(p.isBot) }))
    };
  }

  function broadcastLobby() {
    if (gamePhase === 'lobby') syncBots();
    broadcast({
      type: 'lobby',
      players: players.map(p => ({
        id: p.id, name: p.name, color: p.color, carModel: p.carModel || 'f1',
        isHost: p.isHost, isBot: Boolean(p.isBot),
        disconnected: Boolean(!p.isBot && (!p.ws || p.disconnectedAt !== null))
      })),
      botCount: botCountTarget, botDifficulty, mode: gameMode, speed: gameSpeed, weather: gameWeather, biome: gameBiome,
      mapSize, qualifying: qualifyingEnabled, worldW, worldH, hasTrack: Boolean(trackData), activePreset: getActivePreset(), activeTrack: getActiveTrackMeta(), hostEditingTrack, phase: gamePhase,
      hostReconnecting: getHostReconnectingPayload(),
      hostHandoff: lastHostHandoff
    });
  }

  function setupRaceStart(gridOrder) {
    if (!trackData) return;
    clearHostGraceTimer();
    lastHostHandoff = null;
    ensureSpatial();
    const rowBehindIdx = (TRACK_N - 16) % TRACK_N;
    const rowA = getLateralOffsets(4), rowB = getLateralOffsets(Math.max(1, players.length - 4));
    let ordered = players;
    if (Array.isArray(gridOrder) && gridOrder.length > 0) {
      const byId = new Map(players.map(p => [p.id, p]));
      ordered = gridOrder.map(id => byId.get(id)).filter(Boolean);
      for (const p of players) if (!ordered.includes(p)) ordered.push(p);
    }
    countdownT = COUNTDOWN_DURATION; raceTime = 0; currentEliminationLap = 1;
    explosionOrderCounter = 0; eliminationOrderCounter = 0; lastResults = []; lastQualResults = [];
    clearFinishBeatTimer();
    resetBroadcastTracking();

    ordered.forEach((p, idx) => {
      let startIdx = 0, lat = 0;
      if (Array.isArray(gridOrder) && gridOrder.length > 0) {
        const row = idx >> 1, rowSpacing = Math.max(8, Math.ceil(60 / (trackData.length / TRACK_N || 1)));
        startIdx = (TRACK_N - ((row * rowSpacing) % TRACK_N)) % TRACK_N;
        lat = (idx & 1) === 0 ? -20 : 20;
      } else if (players.length <= 4) {
        lat = getLateralOffsets(players.length)[idx] ?? 0;
      } else if (idx < 4) {
        lat = rowA[idx];
      } else {
        startIdx = rowBehindIdx; lat = rowB[idx - 4] ?? 0;
      }
      const startPt = trackData.center[startIdx], tang = trackData.tangents[startIdx];
      const startHeading = tang.angle, startDelta = signedCircularDelta(0, startIdx);
      const x = Math.max(18, Math.min(worldW - 18, startPt.x - tang.ty * lat));
      const y = Math.max(18, Math.min(worldH - 18, startPt.y + tang.tx * lat));
      p.car = {
        slot: idx, id: p.id, name: p.name, color: p.color, carModel: p.carModel || 'f1',
        x, y, vx: 0, vy: 0, speed: 0, heading: startHeading, cosH: Math.cos(startHeading), sinH: Math.sin(startHeading),
        targetHeading: startHeading, steer: 0, gas: false, inSlipstream: false,
        lap: 1, lapTime: 0, elapsed: 0, lapTimes: [], bestLap: null,
        finished: false, eliminated: false, exploded: false, explosionOrder: 0, eliminationOrder: 0,
        off: false, offSecondsLap: 0, offSecondsTotal: 0, maxSpeedKmh: 0, speedKmh: 0,
        wrongWayTicks: 0, wrongWay: false,
        nextCheckpointIdx: 0, trackIdx: startIdx, startDelta, lapDistance: startDelta, progress: startDelta, rank: idx + 1, liveGap: 0,
        cooldowns: new Float32Array(8), hasCooldown: false
      };
      p.inputHeading = startHeading;
      p.inputGas = false;
    });
    updateCarRankings();
    refreshOpenWs();
  }

  function updateCarRankings() {
    let n = 0;
    for (let i = 0; i < players.length; i++) {
      const c = players[i].car;
      if (!c) continue;
      c.progress = c.finished ? TOTAL_LAPS * TRACK_N : (c.lap - 1) * TRACK_N + c.lapDistance;
      rankScratch[n++] = c;
    }
    for (let i = 1; i < n; i++) {
      const cur = rankScratch[i];
      let j = i - 1;
      while (j >= 0 && compareCars(rankScratch[j], cur) > 0) { rankScratch[j + 1] = rankScratch[j]; j--; }
      rankScratch[j + 1] = cur;
    }
    const leader = n > 0 ? rankScratch[0] : null;
    const trackLen = (trackData && trackData.length > 0) ? trackData.length : 2400;
    const maxRoadSpeed = MAX_SPEED * (SPEED_SCALES[gameSpeed] || 1);
    const pxPerIdx = trackLen / TRACK_N;
    for (let i = 0; i < n; i++) {
      const c = rankScratch[i];
      c.rank = i + 1;
      if (i === 0 || !leader || c.finished || c.eliminated || c.exploded) {
        c.liveGap = 0;
      } else {
        const deltaProg = Math.max(0, leader.progress - c.progress);
        if (deltaProg >= TRACK_N) {
          c.liveGap = -Math.floor(deltaProg / TRACK_N);
        } else if (deltaProg <= 0.05) {
          c.liveGap = 0;
        } else {
          const distPx = deltaProg * pxPerIdx;
          const refSpeed = Math.max(maxRoadSpeed * 0.82, ((leader.speed || 0) + (c.speed || 0)) * 0.5);
          c.liveGap = Math.min(99.9, Math.round((distPx / refSpeed) * 10) / 10);
        }
      }
    }
    rankLen = n;
  }

  function finishRace() {
    clearFinishBeatTimer();
    if (gamePhase === 'finish') return;
    setGamePhase('finish');
    updateCarRankings();
    const sorted = rankScratch.slice(0, rankLen);
    const winner = sorted.find(c => c.finished);
    const winnerTime = winner ? winner.elapsed : null;
    lastResults = sorted.map((c, idx) => {
      const status = c.exploded ? 'exploded' : (c.eliminated ? 'eliminated' : (c.finished ? 'finished' : 'unfinished'));
      const lapTimesR = c.lapTimes.map(t => Math.round(t * 100) / 100);
      return {
        position: idx + 1, id: c.id, name: c.name, color: c.color, carModel: c.carModel || 'f1', status,
        totalTime: Math.round((c.finished ? c.elapsed : (c.elapsed || raceTime)) * 100) / 100,
        lapTimes: lapTimesR, bestLap: lapTimesR.length > 0 ? Math.min(...lapTimesR) : null,
        maxSpeedKmh: c.maxSpeedKmh || 0, offSecondsTotal: Math.round((c.offSecondsTotal || 0) * 100) / 100,
        gapToWinner: (c.finished && winnerTime !== null) ? Math.round((c.elapsed - winnerTime) * 100) / 100 : null
      };
    });
    isQualifyingRace = false; qualifyingOrder = null; lastQualResults = [];
    broadcastState();
    broadcast({ type: 'finish', mode: gameMode, results: lastResults });
    broadcastLobby();
  }

  function finishQualifying() {
    if (gamePhase !== 'race' || !isQualifyingRace) return;
    updateCarRankings();
    const cars = rankScratch.slice(0, rankLen);
    const ordered = cars.filter(c => c.finished).sort((a, b) => (a.elapsed - b.elapsed) || (a.id - b.id))
      .concat(cars.filter(c => !c.finished).sort((a, b) => (b.progress - a.progress) || (a.id - b.id)));
    qualifyingOrder = ordered.map(c => c.id);
    lastQualResults = ordered.map((c, idx) => ({
      position: idx + 1, id: c.id, name: c.name, color: c.color, carModel: c.carModel || 'f1',
      status: c.finished ? 'finished' : 'unfinished',
      totalTime: c.finished ? Math.round(c.elapsed * 100) / 100 : null,
      progress: Math.round(c.progress * 10) / 10,
      lapTimes: c.lapTimes.map(t => Math.round(t * 100) / 100)
    }));
    setGamePhase('qualPause');
    clearQualTimer();
    qualPauseEndAt = Date.now() + QUAL_PAUSE_MS;
    broadcast({
      type: 'qualFinish',
      results: lastQualResults,
      pauseMs: QUAL_PAUSE_MS
    });
    broadcastLobby();
    qualTimer = setTimeout(() => {
      qualTimer = null;
      qualPauseEndAt = 0;
      if (gamePhase !== 'qualPause') return;
      if (!trackData || players.length < 1) {
        setGamePhase('lobby');
        lastQualResults = [];
        promoteQueuedSpectators();
        syncBots();
        broadcastLobby();
        return;
      }
      if (players.length === 1 && gameMode !== 'time') gameMode = 'time';
      isQualifyingRace = false; setGamePhase('countdown');
      setupRaceStart(qualifyingOrder);
      broadcastLobby(); broadcast(buildRaceMetaPayload()); broadcastState();
    }, QUAL_PAUSE_MS);
  }

  function checkRaceEndConditions() {
    if (gamePhase !== 'race') return;
    if (finishBeatTimer !== null || finishBeatRemainingSec > 0) return;
    let total = 0, active = 0, finished = 0, lastActive = null, hasKnockout = false;
    for (let i = 0; i < players.length; i++) {
      const c = players[i].car;
      if (!c) continue;
      total++;
      if (c.exploded || c.eliminated) hasKnockout = true;
      if (c.finished) finished++;
      else if (!c.eliminated && !c.exploded) { active++; lastActive = c; }
    }
    if (total === 0) { if (isQualifyingRace) finishQualifying(); else finishRace(); return; }
    if (isQualifyingRace) { if (active === 0) finishQualifying(); return; }
    if (gameMode === 'time') {
      if (active === 0) finishRace();
    } else if (active === 0 || (active === 1 && finished === 0)) {
      if (active === 1 && finished === 0 && lastActive) { lastActive.finished = true; lastActive.elapsed = raceTime; }
      if (hasKnockout && (gameMode === 'explosion' || gameMode === 'elimination')) {
        updateCarRankings();
        broadcastState();
        finishBeatRemainingSec = KNOCKOUT_FINISH_BEAT_SEC;
        finishBeatTimer = setTimeout(() => {
          finishBeatTimer = null;
          finishBeatRemainingSec = 0;
          if (gamePhase === 'race') finishRace();
        }, KNOCKOUT_FINISH_BEAT_MS);
        if (typeof finishBeatTimer.unref === 'function') finishBeatTimer.unref();
        return;
      }
      finishRace();
    }
  }

  function updateBotAI(botPlayer, maxRoadSpeed, sp) {
    const c = botPlayer.car;
    if (!c || c.finished || c.eliminated || c.exploded) return;
    const profile = botPlayer.botProfile;
    const curIdx = c.trackIdx, maxCurve = sp.maxCurveAt[curIdx], tCurX = sp.tx[curIdx], tCurY = sp.ty[curIdx];
    let targetLat = botPlayer.botLaneOffset;
    if (profile.wobbleAmp > 0) targetLat += Math.sin(raceTime * 1.7 + botPlayer.id * 2.3) * profile.wobbleAmp;

    let speedBlocked = false;
    for (let i = 0; i < players.length; i++) {
      const oc = players[i].car;
      if (!oc || oc === c || oc.finished || oc.eliminated || oc.exploded) continue;
      const dx = oc.x - c.x, dy = oc.y - c.y, distSq = dx * dx + dy * dy;
      if (distSq < 16900 && distSq > 1) {
        const fwd = dx * tCurX + dy * tCurY;
        if (fwd > -8 && fwd < 115) {
          const lat = -dx * tCurY + dy * tCurX;
          if (lat > -34 && lat < 34) {
            targetLat += lat >= 0 ? -26 : 26;
            if (fwd < 48 && lat > -22 && lat < 22) speedBlocked = true;
          }
        }
      }
    }
    if (targetLat < -42) targetLat = -42; else if (targetLat > 42) targetLat = 42;
    if (c.off) targetLat *= 0.25;

    const curSpd = c.speed;
    const targetIdx = (curIdx + ((profile.lookAhead + Math.min(1, curSpd / maxRoadSpeed) * 6 + 0.5) | 0)) % 360;
    const aimX = sp.cx[targetIdx] - sp.ty[targetIdx] * targetLat;
    const aimY = sp.cy[targetIdx] + sp.tx[targetIdx] * targetLat;
    const desiredHeading = Math.atan2(aimY - c.y, aimX - c.x);

    const prevInput = botPlayer.inputHeading;
    let diffH = desiredHeading - prevInput;
    if (diffH > Math.PI) diffH -= TAU; else if (diffH < -Math.PI) diffH += TAU;
    const maxStep = profile.reactionRate * DT;
    if (diffH >= -maxStep && diffH <= maxStep) botPlayer.inputHeading = desiredHeading;
    else {
      let nh = prevInput + (diffH > 0 ? maxStep : -maxStep);
      if (nh > Math.PI) nh -= TAU; else if (nh < -Math.PI) nh += TAU;
      botPlayer.inputHeading = nh;
    }

    let desiredSpeed = maxRoadSpeed * profile.speedFactor;
    if (maxCurve > 0.22) desiredSpeed *= 1 - Math.min(1, (maxCurve - 0.22) / 0.95) * (1 - profile.cornerSpeedFactor);
    if (gameWeather === 'rain' && maxCurve > 0.25) desiredSpeed *= 0.88;
    if (speedBlocked) desiredSpeed *= 0.72;
    let hErr = desiredHeading - c.heading;
    if (hErr > Math.PI) hErr -= TAU; else if (hErr < -Math.PI) hErr += TAU;
    botPlayer.inputGas = !((hErr > 0.85 || hErr < -0.85) && curSpd > maxRoadSpeed * 0.45) && curSpd < desiredSpeed;
  }

  function clampCarBoundsAndSpeed(c, maxRoadSpeed, maxOffSpeed) {
    if (c.x < 18) { c.x = 18; if (c.vx < 0) c.vx = 0; }
    else if (c.x > worldW - 18) { c.x = worldW - 18; if (c.vx > 0) c.vx = 0; }
    if (c.y < 18) { c.y = 18; if (c.vy < 0) c.vy = 0; }
    else if (c.y > worldH - 18) { c.y = worldH - 18; if (c.vy > 0) c.vy = 0; }
    const cap = c.off ? maxOffSpeed : (c.inSlipstream ? maxRoadSpeed * SLIPSTREAM_SPEED_BOOST : maxRoadSpeed);
    const spdSq = c.vx * c.vx + c.vy * c.vy;
    let spd;
    if (spdSq > cap * cap) {
      spd = Math.sqrt(spdSq);
      const s = cap / spd;
      c.vx *= s; c.vy *= s; spd = cap;
    } else {
      spd = Math.sqrt(spdSq);
    }
    c.speed = spd;
    const kmh = (spd * 0.4 + 0.5) | 0;
    c.speedKmh = kmh;
    if (kmh > c.maxSpeedKmh) c.maxSpeedKmh = kmh;
  }

  function stepPhysics() {
    if (gamePhase === 'qualPause') return;
    if (gamePhase === 'countdown') {
      countdownT -= DT;
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.car) p.car.targetHeading = p.inputHeading;
      }
      if (countdownT <= 0) { countdownT = 0; setGamePhase('race'); }
      return;
    }
    if (gamePhase !== 'race' || !trackData) return;
    if (finishBeatRemainingSec > 0) {
      finishBeatRemainingSec -= DT;
      if (finishBeatRemainingSec <= 0) {
        clearFinishBeatTimer();
        finishRace();
      }
      return;
    }
    const sp = trackData._spatial || ensureSpatial();

    raceTime += DT;
    if (isQualifyingRace && raceTime > 75) { finishQualifying(); return; }
    if (!isQualifyingRace && raceTime > 120) {
      let anyHuman = false;
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (!p.isBot && isCarActive(p.car)) { anyHuman = true; break; }
      }
      if (!anyHuman) { finishRace(); return; }
    }

    const speedScale = SPEED_SCALES[gameSpeed] || 1.0;
    const isRain = gameWeather === 'rain';
    const weatherGripScale = isRain ? 0.6 : 1.0;
    const baseScaledMax = MAX_SPEED * speedScale;
    const maxRoadSpeed = baseScaledMax * (isRain ? 0.9 : 1.0);
    const maxOffSpeed = OFF_SPEED * speedScale * (isRain ? 0.9 : 1.0);
    const accelStep = ACCEL * speedScale * DT;
    const latDampOff = isRain ? LAT_DAMP_OFF_RAIN : LAT_DAMP_OFF_DRY;

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (p.isBot) updateBotAI(p, maxRoadSpeed, sp);
      const c = p.car;
      if (!c) continue;

      if (c.hasCooldown) {
        let stillHas = false;
        const cds = c.cooldowns;
        for (let k = 0; k < 8; k++) {
          if (cds[k] > 0) { cds[k] -= DT; if (cds[k] > 0) stillHas = true; else cds[k] = 0; }
        }
        c.hasCooldown = stillHas;
      }

      if (c.finished || c.eliminated || c.exploded) { c.speed = 0; c.speedKmh = 0; c.inSlipstream = false; c.steer = 0; c.wrongWay = false; c.wrongWayTicks = 0; continue; }

      c.lapTime += DT;
      c.elapsed = raceTime;
      c.targetHeading = p.inputHeading;
      c.gas = p.inputGas;

      let angleDiff = c.targetHeading - c.heading;
      if (angleDiff > Math.PI) angleDiff -= TAU; else if (angleDiff < -Math.PI) angleDiff += TAU;
      c.steer = Math.max(-1, Math.min(1, angleDiff * 2.2));
      if (angleDiff !== 0) {
        let nh = (angleDiff >= -MAX_TURN_STEP && angleDiff <= MAX_TURN_STEP)
          ? c.targetHeading
          : c.heading + (angleDiff > 0 ? MAX_TURN_STEP : -MAX_TURN_STEP);
        if (nh > Math.PI) nh -= TAU; else if (nh < -Math.PI) nh += TAU;
        c.heading = nh;
        c.cosH = Math.cos(nh);
        c.sinH = Math.sin(nh);
      }

      const fx = c.cosH, fy = c.sinH;

      // Passive aerodynamic slipstream detection (on-road behind another active car)
      let slip = false;
      if (!c.off && c.gas && c.speed > 75) {
        for (let j = 0; j < players.length; j++) {
          if (j === i) continue;
          const oc = players[j].car;
          if (!oc || oc.finished || oc.eliminated || oc.exploded) continue;
          const dx = oc.x - c.x, dy = oc.y - c.y;
          const fwd = dx * fx + dy * fy;
          if (fwd >= SLIPSTREAM_MIN_DIST && fwd <= SLIPSTREAM_MAX_DIST) {
            const lat = -dx * fy + dy * fx;
            if (lat >= -SLIPSTREAM_LAT_MAX && lat <= SLIPSTREAM_LAT_MAX) {
              if (fx * oc.cosH + fy * oc.sinH > 0.7) { slip = true; break; }
            }
          }
        }
      }
      c.inSlipstream = slip;

      let vForward = c.vx * fx + c.vy * fy;
      let vLat = -c.vx * fy + c.vy * fx;
      if (c.gas) vForward += slip ? accelStep * SLIPSTREAM_ACCEL_BOOST : accelStep;
      const drag = c.off ? DRAG_OFF : (slip ? DRAG_ROAD_SLIP : DRAG_ROAD);
      vForward *= drag;
      vLat *= drag;
      const curMax = c.off ? maxOffSpeed : (slip ? maxRoadSpeed * SLIPSTREAM_SPEED_BOOST : maxRoadSpeed);
      if (vForward < 0) vForward = 0; else if (vForward > curMax) vForward = curMax;

      if (c.off) {
        vLat *= latDampOff;
      } else {
        const ratio = vForward < baseScaledMax ? vForward / baseScaledMax : 1;
        const gx = (6.5 - 4.1 * ratio) * weatherGripScale * DT;
        // 4th-order Taylor polynomial for exp(-gx) on gx in [0.024, 0.109] (error < 1.3e-8)
        vLat *= 1 - gx + gx * gx * (0.5 - gx * (0.16666666666666666 - gx * 0.041666666666666664));
      }

      c.vx = fx * vForward - fy * vLat;
      c.vy = fy * vForward + fx * vLat;
      c.x += c.vx * DT;
      c.y += c.vy * DT;
      clampCarBoundsAndSpeed(c, maxRoadSpeed, maxOffSpeed);

      const prevIdx = c.trackIdx;
      updateCarTrackPosition(c, sp);
      if (c.off) { c.offSecondsLap += DT; c.offSecondsTotal += DT; }

      let stepDelta = c.trackIdx - prevIdx;
      if (stepDelta > 180) stepDelta -= 360; else if (stepDelta < -180) stepDelta += 360;
      if (stepDelta > -60 && stepDelta < 60) {
        const minAllowed = (c.lap === 1 && c.nextCheckpointIdx === 0 && c.startDelta < 0) ? c.startDelta : 0;
        const maxAllowed = (c.nextCheckpointIdx + 1) * 45;
        let nextDist = c.lapDistance + stepDelta;
        if (nextDist < minAllowed) nextDist = minAllowed;
        if (nextDist > maxAllowed) nextDist = maxAllowed;
        if (nextDist > 360) nextDist = 360;
        c.lapDistance = nextDist;
      }

      const tangX = sp.tx[c.trackIdx], tangY = sp.ty[c.trackIdx];
      const velDot = c.vx * tangX + c.vy * tangY;
      const headDot = fx * tangX + fy * tangY;
      if (c.speed > 25 && velDot < -20 && headDot < -0.35) {
        c.wrongWayTicks = Math.min(60, (c.wrongWayTicks || 0) + 1);
        if (c.wrongWayTicks >= 24) c.wrongWay = true;
      } else if (velDot > 15 && headDot > 0.2) {
        c.wrongWayTicks = 0;
        c.wrongWay = false;
      } else if (c.wrongWayTicks > 0) {
        c.wrongWayTicks = Math.max(0, c.wrongWayTicks - (c.speed < 25 ? 2 : 1));
        if (c.wrongWayTicks === 0) c.wrongWay = false;
      }

      if (!c.off) {
        if (c.nextCheckpointIdx < 7) {
          if (circularIndexDist(c.trackIdx, CHECKPOINTS[c.nextCheckpointIdx]) <= 15) c.nextCheckpointIdx++;
        } else if (circularIndexDist(c.trackIdx, 0) <= 15 && hasCrossedStartLinePlane(c.x, c.y)) {
          const lt = c.lapTime;
          c.lapTimes.push(lt);
          if (c.bestLap === null || lt < c.bestLap) c.bestLap = lt;
          c.lapTime = 0; c.offSecondsLap = 0; c.nextCheckpointIdx = 0; c.lapDistance = 0;
          c.wrongWayTicks = 0; c.wrongWay = false;

          const doneLap = c.lap;
          if (c.lap >= (isQualifyingRace ? 1 : TOTAL_LAPS)) {
            snapCarToFinishLine(c);
            c.finished = true; c.elapsed = raceTime;
            c.vx = 0; c.vy = 0; c.speed = 0; c.speedKmh = 0; c.inSlipstream = false; c.wrongWay = false; c.wrongWayTicks = 0;
          } else {
            c.lap++;
          }

          if (!isQualifyingRace && gameMode === 'elimination' && doneLap === currentEliminationLap) {
            currentEliminationLap++;
            updateCarRankings();
            let actLen = 0;
            for (let r = rankLen - 1; r >= 0; r--) {
              const rc = rankScratch[r];
              if (!rc.finished && !rc.eliminated && !rc.exploded) activeScratch[actLen++] = rc;
            }
            if (actLen > 0) {
              const victims = doneLap >= TOTAL_LAPS ? actLen : Math.min(actLen - 1, Math.ceil((actLen - 1) / Math.max(1, TOTAL_LAPS - doneLap + 1)));
              for (let vi = 0; vi < victims; vi++) {
                const v = activeScratch[vi];
                v.eliminated = true; v.eliminationOrder = ++eliminationOrderCounter;
                v.vx = 0; v.vy = 0; v.speed = 0; v.speedKmh = 0; v.inSlipstream = false; v.wrongWay = false; v.wrongWayTicks = 0;
              }
            }
          }
        }
      }
    }

    let actCount = 0;
    for (let i = 0; i < players.length; i++) {
      const c = players[i].car;
      if (c && !c.finished && !c.eliminated && !c.exploded) activeScratch[actCount++] = c;
    }
    for (let i = 0; i < actCount; i++) {
      const a = activeScratch[i];
      if (a.exploded || a.eliminated || a.finished) continue;
      for (let j = i + 1; j < actCount; j++) {
        const b = activeScratch[j];
        if (b.exploded || b.eliminated || b.finished) continue;
        const dx = b.x - a.x, dy = b.y - a.y, distSq = dx * dx + dy * dy;
        if (distSq >= CAR_COLLISION_DIST_SQ) continue;

        const dist = Math.sqrt(distSq);
        const nx = dist > 1e-5 ? dx / dist : 1, ny = dist > 1e-5 ? dy / dist : 0;
        const overlap = CAR_COLLISION_DIST - dist;
        let explodedCar = null, survivorCar = null;

        if (!isQualifyingRace && gameMode === 'explosion' && a.cooldowns[b.slot] <= 0 && b.cooldowns[a.slot] <= 0) {
          a.cooldowns[b.slot] = 1.5; b.cooldowns[a.slot] = 1.5;
          a.hasCooldown = true; b.hasCooldown = true;
          if (Math.abs(a.offSecondsLap - b.offSecondsLap) > 0.05) {
            explodedCar = a.offSecondsLap > b.offSecondsLap ? a : b;
            survivorCar = explodedCar === a ? b : a;
          }
        }

        if (explodedCar && survivorCar) {
          explodedCar.exploded = true;
          explodedCar.explosionOrder = ++explosionOrderCounter;
          explodedCar.vx = 0; explodedCar.vy = 0; explodedCar.speed = 0; explodedCar.speedKmh = 0; explodedCar.inSlipstream = false; explodedCar.wrongWay = false; explodedCar.wrongWayTicks = 0;
          pendingExplosions.push([explodedCar.id, survivorCar.id, 'off_track_collision']);
          const sign = survivorCar === b ? 1 : -1;
          survivorCar.x += sign * nx * overlap; survivorCar.y += sign * ny * overlap;
          const vN = survivorCar.vx * nx + survivorCar.vy * ny;
          survivorCar.vx -= 0.5 * vN * nx; survivorCar.vy -= 0.5 * vN * ny;
          updateCarTrackPosition(survivorCar, sp);
          clampCarBoundsAndSpeed(survivorCar, maxRoadSpeed, maxOffSpeed);
        } else {
          const minId = a.id < b.id ? a.id : b.id;
          const maxId = a.id < b.id ? b.id : a.id;
          const colKey = `${minId}-${maxId}`;
          const lastEmitAt = lastCollisionEmitAt.get(colKey);
          if (!pendingCollisions.has(colKey) && (lastEmitAt === undefined || raceTime - lastEmitAt >= 0.5)) {
            lastCollisionEmitAt.set(colKey, raceTime);
            pendingCollisions.set(colKey, [
              minId,
              maxId,
              Math.round((a.x + b.x) * 0.5),
              Math.round((a.y + b.y) * 0.5)
            ]);
          }
          const half = overlap * 0.5;
          a.x -= nx * half; a.y -= ny * half; b.x += nx * half; b.y += ny * half;
          const relN = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
          if (relN < 0) {
            const imp = 0.5 * relN;
            a.vx += imp * nx; a.vy += imp * ny; b.vx -= imp * nx; b.vy -= imp * ny;
          } else {
            const vaN = a.vx * nx + a.vy * ny, vbN = b.vx * nx + b.vy * ny;
            a.vx -= 0.5 * vaN * nx; a.vy -= 0.5 * vaN * ny; b.vx -= 0.5 * vbN * nx; b.vy -= 0.5 * vbN * ny;
          }
          updateCarTrackPosition(a, sp); updateCarTrackPosition(b, sp);
          clampCarBoundsAndSpeed(a, maxRoadSpeed, maxOffSpeed); clampCarBoundsAndSpeed(b, maxRoadSpeed, maxOffSpeed);
        }
      }
    }

    updateCarRankings();
    checkRaceEndConditions();
  }

  function serializeCarTuple(c, includeOffLap) {
    const flags = (c.finished ? 1 : 0) | (c.eliminated ? 2 : 0) | (c.exploded ? 4 : 0) | (c.off ? 8 : 0) | (c.inSlipstream ? 16 : 0) | (c.wrongWay ? 32 : 0);
    const st = Math.round((c.steer || 0) * 100) / 100;
    const gap = c.liveGap ? (c.liveGap < 0 ? Math.round(c.liveGap) : Math.round(c.liveGap * 10) / 10) : 0;
    const base = `[${c.id},${Math.round(c.x * 100) / 100},${Math.round(c.y * 100) / 100},${Math.round(c.heading * 10000) / 10000},${st},${c.lap},${Math.round(c.lapTime * 100) / 100},${flags},${c.speedKmh},${c.rank},${gap}`;
    if (!includeOffLap) return base + ']';
    const offL = c.offSecondsLap === 0 ? 0 : Math.round(c.offSecondsLap * 100) / 100;
    return `${base},${offL}]`;
  }

  function serializePendingCollisionsJson() {
    if (gamePhase !== 'race' || pendingCollisions.size === 0) return '';
    let out = '';
    for (const c of pendingCollisions.values()) {
      if (out) out += ',';
      out += `[${c[0]},${c[1]},${c[2]},${c[3]}]`;
    }
    return `,"col":[${out}]`;
  }

  function serializePendingExplosionsJson() {
    if (gamePhase !== 'race' || pendingExplosions.length === 0) return '';
    let out = '';
    for (let i = 0; i < pendingExplosions.length; i++) {
      const e = pendingExplosions[i];
      if (out) out += ',';
      out += `[${e[0]},${e[1]},${JSON.stringify(e[2])}]`;
    }
    return `,"exp":[${out}]`;
  }

  function buildFullStateJson() {
    const includeOffLap = gameMode === 'explosion' && !isQualifyingRace;
    let carsJson = '';
    for (let i = 0; i < players.length; i++) {
      const c = players[i].car;
      if (!c) continue;
      if (carsJson) carsJson += ',';
      carsJson += serializeCarTuple(c, includeOffLap);
    }
    if (gamePhase === 'countdown') {
      const cd = countdownT > 0 ? Math.round(countdownT * 100) / 100 : 0;
      return `{"type":"state","phase":"countdown","cd":${cd},"cars":[${carsJson}]}`;
    }
    return `{"type":"state","phase":"${gamePhase}","cars":[${carsJson}]${serializePendingCollisionsJson()}${serializePendingExplosionsJson()}}`;
  }

  function broadcastState() {
    if (gamePhase !== 'countdown' && gamePhase !== 'race' && gamePhase !== 'finish') {
      pendingCollisions.clear();
      pendingExplosions.length = 0;
      return;
    }
    if (openWsList.length === 0) {
      pendingCollisions.clear();
      pendingExplosions.length = 0;
      return;
    }

    const phaseChanged = lastBroadcastPhase !== gamePhase;
    const sendFull = phaseChanged || forceFullStateBroadcast;

    if (gamePhase === 'countdown') {
      pendingCollisions.clear();
      pendingExplosions.length = 0;
      const cd = countdownT > 0 ? Math.round(countdownT * 100) / 100 : 0;
      const lightsOn = Math.min(5, Math.floor(Math.max(0, COUNTDOWN_DURATION - cd) / 0.64) + 1);
      const cdNum = Math.ceil(cd);
      if (sendFull || !countdownSnapshotSent) {
        lastBroadcastPhase = 'countdown';
        countdownSnapshotSent = true;
        lastCountdownLight = lightsOn;
        lastCountdownCeil = cdNum;
        forceFullStateBroadcast = false;
        broadcastFullStateRaw(buildFullStateJson());
        return;
      }
      if (lightsOn === lastCountdownLight && cdNum === lastCountdownCeil) return;
      lastCountdownLight = lightsOn;
      lastCountdownCeil = cdNum;
      broadcastRaw(`{"type":"state","phase":"countdown","cd":${cd}}`);
      return;
    }

    if (gamePhase === 'finish' || sendFull) {
      if (gamePhase === 'race') frozenBroadcastIds.clear();
      const json = buildFullStateJson();
      if (gamePhase === 'race') {
        for (let i = 0; i < players.length; i++) {
          const c = players[i].car;
          if (c && (c.finished || c.eliminated || c.exploded)) frozenBroadcastIds.add(c.id);
        }
      }
      lastBroadcastPhase = gamePhase;
      forceFullStateBroadcast = false;
      broadcastFullStateRaw(json);
      pendingCollisions.clear();
      pendingExplosions.length = 0;
      return;
    }

    // Subsequent 'race' ticks: deduplicate already-transmitted frozen cars
    const includeOffLap = gameMode === 'explosion' && !isQualifyingRace;
    let carsJson = '';
    let totalCars = 0;
    let includedCars = 0;
    for (let i = 0; i < players.length; i++) {
      const c = players[i].car;
      if (!c) continue;
      totalCars++;
      const isFrozen = Boolean(c.finished || c.eliminated || c.exploded);
      if (isFrozen && frozenBroadcastIds.has(c.id)) continue;
      if (carsJson) carsJson += ',';
      carsJson += serializeCarTuple(c, includeOffLap);
      includedCars++;
      if (isFrozen) frozenBroadcastIds.add(c.id);
    }
    const colJson = serializePendingCollisionsJson();
    const expJson = serializePendingExplosionsJson();
    const tickJson = includedCars < totalCars
      ? `{"type":"state","phase":"race","delta":true,"cars":[${carsJson}]${colJson}${expJson}}`
      : `{"type":"state","phase":"race","cars":[${carsJson}]${colJson}${expJson}}`;
    broadcastRaceState(tickJson);
    pendingCollisions.clear();
    pendingExplosions.length = 0;
  }

  function isConnectedHuman(p) {
    return Boolean(p && !p.isBot && p.ws && p.ws.readyState === WebSocket.OPEN && p.disconnectedAt === null);
  }

  function promoteNextHost(previousHost, reason = 'disconnect') {
    hostEditingTrack = false;
    for (const p of players) p.isHost = false;
    const newHost = players.find(p => !p.isBot && (!previousHost || p.id !== previousHost.id) && isConnectedHuman(p));
    if (!newHost) return null;
    newHost.isHost = true;
    const handoff = {
      id: ++hostHandoffSeq,
      newHostId: newHost.id,
      newHostName: newHost.name,
      previousHostId: previousHost ? previousHost.id : null,
      previousHostName: previousHost ? previousHost.name : null,
      reason
    };
    lastHostHandoff = handoff;
    if (previousHost) {
      previousHost.lostHostTo = handoff;
    }
    sendTo(newHost.ws, {
      type: 'welcome', id: newHost.id, isHost: true, color: newHost.color,
      carModel: newHost.carModel || 'f1', name: newHost.name, sessionToken: newHost.sessionToken,
      hostHandoff: handoff
    });
    return newHost;
  }

  function startHostGraceTimer(hostPlayer) {
    clearHostGraceTimer();
    if (!hostPlayer || !hostPlayer.isHost) return;
    const entry = {
      hostId: hostPlayer.id,
      hostName: hostPlayer.name,
      expiresAt: Date.now() + LOBBY_HOST_GRACE_MS,
      totalMs: LOBBY_HOST_GRACE_MS,
      timer: null
    };
    entry.timer = setTimeout(() => {
      if (hostGrace !== entry) return;
      hostGrace = null;
      if (gamePhase !== 'lobby' && gamePhase !== 'finish') return;
      const currentTarget = players.find(p => p.id === hostPlayer.id);
      if (!currentTarget || isConnectedHuman(currentTarget) || !currentTarget.isHost) return;
      promoteNextHost(currentTarget, 'grace_expired');
      refreshOpenWs();
      broadcastLobby();
    }, LOBBY_HOST_GRACE_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    hostGrace = entry;
  }

  function removeDisconnectedPlayer(targetPlayer, options = {}) {
    if (!targetPlayer) return;
    if (targetPlayer.reconnectTimer) { clearTimeout(targetPlayer.reconnectTimer); targetPlayer.reconnectTimer = null; }
    if (isHostInGrace(targetPlayer.id)) clearHostGraceTimer();
    const wasHost = targetPlayer.isHost;
    players = players.filter(p => p.id !== targetPlayer.id);
    const remainingHumans = players.filter(p => !p.isBot);
    if (remainingHumans.length === 0) {
      clearQualTimer(); clearFinishBeatTimer(); clearAllReconnectTimers(); lastHostHandoff = null; players = [];
      setGamePhase('lobby'); hostEditingTrack = false; isQualifyingRace = false; qualifyingOrder = null; lastResults = []; lastQualResults = [];
      const promotedCount = promoteQueuedSpectators();
      if (promotedCount > 0) {
        syncBots();
        broadcastLobby();
      } else {
        refreshOpenWs();
      }
      return;
    }
    if (wasHost) {
      const reason = options.reason || 'disconnect';
      promoteNextHost(targetPlayer, reason);
    } else if (hostGrace && !remainingHumans.some(p => isConnectedHuman(p))) {
      clearHostGraceTimer();
    }
    refreshOpenWs();
    rebalanceSpectatorQueue();
    if (gamePhase === 'race' || gamePhase === 'countdown') {
      forceFullStateBroadcast = true;
      updateCarRankings();
      checkRaceEndConditions();
    }
    broadcastLobby();
  }

  function getPlayerDrawLimiter(player, fallbackLimiter) {
    if (!player) return fallbackLimiter;
    if (!player.drawLimiter) {
      player.drawLimiter = fallbackLimiter || createTokenBucket(WS_RATE_DRAW_BURST, WS_RATE_DRAW_PER_SEC);
    }
    return player.drawLimiter;
  }

  function canLoadCloudTrack(sessionToken) {
    if (gamePhase !== 'lobby') {
      return { ok: false, status: 409, error: 'Trať lze načíst pouze v lobby před startem závodu.' };
    }
    const hostPlayer = typeof sessionToken === 'string' && sessionToken
      ? players.find(p => !p.isBot && p.sessionToken === sessionToken)
      : null;
    if (!hostPlayer || !hostPlayer.isHost || !isConnectedHuman(hostPlayer)) {
      return { ok: false, status: 403, error: 'Trať může načíst pouze aktuální hostitel.' };
    }
    return { ok: true, hostPlayer };
  }

  function loadCloudTrack({ sessionToken, points, mapSize: targetMapSize, biome: targetBiome, trackMeta } = {}) {
    const access = canLoadCloudTrack(sessionToken);
    if (!access.ok) return access;
    const hostPlayer = access.hostPlayer;
    if (!getPlayerDrawLimiter(hostPlayer).take()) {
      return { ok: false, status: 429, error: 'Příliš mnoho požadavků na změnu tratě. Počkej chvíli.' };
    }
    if (targetMapSize !== undefined && targetMapSize !== null && !isValidMapSize(targetMapSize)) {
      return { ok: false, status: 400, error: 'Neplatná velikost mapy.' };
    }
    const nextMapSize = isValidMapSize(targetMapSize) ? targetMapSize : mapSize;
    const nextWorldW = MAP_SIZES[nextMapSize].w;
    const nextWorldH = MAP_SIZES[nextMapSize].h;
    const nextBiome = VALID_BIOMES.includes(targetBiome) ? targetBiome : gameBiome;

    let validated;
    try {
      validated = buildAndValidateTrackForWorld(points, nextWorldW, nextWorldH);
    } catch (err) {
      console.error('Failed to validate or index cloud track:', err);
      return { ok: false, status: 400, error: 'Trať se nepodařilo zpracovat.' };
    }
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.errors.join(' ') };
    }

    const normalized = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (p && typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        normalized.push({ x: p.x / nextWorldW, y: p.y / nextWorldH });
      }
    }

    gameBiome = nextBiome;
    mapSize = nextMapSize;
    worldW = nextWorldW;
    worldH = nextWorldH;
    trackData = validated.track;
    const meta = sanitizeTrackMeta(trackMeta, hostPlayer ? hostPlayer.name : null);
    activeTrackSource = {
      type: 'custom',
      normalized,
      trackId: meta.trackId,
      name: meta.name || 'Vlastní trať',
      ownerName: meta.ownerName
    };
    hostEditingTrack = false;

    broadcastLobby();
    refreshOpenWs();
    if (openWsList.length > 0) broadcastRaw(getTrackMsgJson(trackData));

    return { ok: true, mapSize, worldW, worldH, biome: gameBiome, length: trackData.length };
  }

  function handleConnection(ws) {
    let joinedPlayer = null;
    let joinedSpectator = null;
    const unjoinedLimiter = createTokenBucket(WS_RATE_UNJOINED_BURST, WS_RATE_UNJOINED_PER_SEC);
    const joinedLimiter = createTokenBucket(WS_RATE_JOINED_BURST, WS_RATE_JOINED_PER_SEC);
    const drawLimiter = createTokenBucket(WS_RATE_DRAW_BURST, WS_RATE_DRAW_PER_SEC);
    let unjoinedViolations = 0;
    let joinedViolations = 0;
    let unjoinedTimer = null;

    function clearUnjoinedTimer() {
      if (unjoinedTimer) {
        clearTimeout(unjoinedTimer);
        unjoinedTimers.delete(unjoinedTimer);
        unjoinedTimer = null;
      }
    }

    if (typeof ws.close === 'function') {
      unjoinedTimer = setTimeout(() => {
        if (unjoinedTimer) {
          unjoinedTimers.delete(unjoinedTimer);
          unjoinedTimer = null;
        }
        if (!joinedPlayer && !joinedSpectator && ws.readyState === WebSocket.OPEN) {
          ws.close(1008, 'Join timeout');
        }
      }, unjoinedTimeoutMs);
      if (typeof unjoinedTimer.unref === 'function') unjoinedTimer.unref();
      unjoinedTimers.add(unjoinedTimer);
    }

    ws.isAlive = true;
    ws.needsFullState = false;
    if (typeof ws.on === 'function') {
      ws.on('error', () => {});
      ws.on('pong', () => { ws.isAlive = true; });
    }

    ws.on('message', (rawMsg) => {
      if (!joinedPlayer && !joinedSpectator) {
        if (!unjoinedLimiter.take()) {
          unjoinedViolations++;
          if (unjoinedViolations >= 3 && typeof ws.close === 'function') {
            ws.close(1008, 'Rate limit exceeded');
          }
          return;
        }
      } else if (!joinedLimiter.take()) {
        joinedViolations++;
        if (joinedViolations >= 60 && typeof ws.close === 'function') {
          ws.close(1008, 'Rate limit exceeded');
        }
        return;
      }

      let msg;
      try { msg = JSON.parse(typeof rawMsg === 'string' ? rawMsg : rawMsg.toString()); } catch { return; }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'reconnect' && typeof msg.sessionToken === 'string') {
        if (joinedPlayer || joinedSpectator) return;
        const existing = players.find(p => !p.isBot && p.sessionToken === msg.sessionToken);
        if (!existing) {
          sendTo(ws, { type: 'error', code: 'session_expired', message: 'Relace vypršela. Připoj se znovu.' });
          return;
        }
        if (existing.reconnectTimer) { clearTimeout(existing.reconnectTimer); existing.reconnectTimer = null; }
        const wasInHostGrace = isHostInGrace(existing.id);
        if (wasInHostGrace) clearHostGraceTimer();
        existing.ws = ws;
        existing.disconnectedAt = null;
        const otherConnectedHost = players.find(p => p.id !== existing.id && isConnectedHuman(p) && p.isHost);
        let reconnectHandoff = null;
        if (!otherConnectedHost) {
          for (const p of players) p.isHost = false;
          existing.isHost = true;
          existing.lostHostTo = null;
          existing.wasHostBeforeDisconnect = false;
        } else {
          existing.isHost = false;
          if (existing.lostHostTo || existing.wasHostBeforeDisconnect) {
            reconnectHandoff = {
              id: existing.lostHostTo ? existing.lostHostTo.id : ++hostHandoffSeq,
              newHostId: otherConnectedHost.id,
              newHostName: otherConnectedHost.name,
              previousHostId: existing.id,
              previousHostName: existing.name,
              reason: (existing.lostHostTo && existing.lostHostTo.reason) || 'grace_expired'
            };
          }
          existing.lostHostTo = null;
          existing.wasHostBeforeDisconnect = false;
        }
        existing.drawLimiter = drawLimiter;
        joinedPlayer = existing;
        clearUnjoinedTimer();
        refreshOpenWs();
        const welcomePayload = {
          type: 'welcome', id: existing.id, isHost: existing.isHost, color: existing.color,
          carModel: existing.carModel || 'f1', name: existing.name, sessionToken: existing.sessionToken, reconnected: true
        };
        if (reconnectHandoff) welcomePayload.hostHandoff = reconnectHandoff;
        sendTo(ws, welcomePayload);
        if (trackData) sendRaw(ws, getTrackMsgJson(trackData, true));
        broadcastLobby();
        if (gamePhase === 'countdown' || gamePhase === 'race' || gamePhase === 'finish') {
          sendTo(ws, buildRaceMetaPayload());
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(buildFullStateJson());
            ws.needsFullState = false;
          }
        }
        if (gamePhase === 'finish') {
          sendTo(ws, { type: 'finish', mode: gameMode, results: lastResults, reconnected: true });
        } else if (gamePhase === 'qualPause') {
          const remainingMs = qualPauseEndAt > 0 ? Math.max(0, qualPauseEndAt - Date.now()) : QUAL_PAUSE_MS;
          sendTo(ws, { type: 'qualFinish', results: lastQualResults, pauseMs: remainingMs, reconnected: true });
        }
        return;
      }

      if (msg.type === 'join') {
        if (joinedPlayer || joinedSpectator) return;
        const rawName = typeof msg.name === 'string' ? msg.name.trim() : '';
        const cleanName = Array.from(rawName || 'Hráč').slice(0, 20).join('');
        const requestedModel = typeof msg.carModel === 'string' && VALID_CAR_MODELS.includes(msg.carModel) ? msg.carModel : null;
        if (gamePhase !== 'lobby') {
          pruneClosedSpectators();
          if (spectators.length >= maxSpectators) {
            sendTo(ws, { type: 'error', message: 'Místnost i sledování jsou momentálně plné. Zkus to za chvíli.' });
            return;
          }
          const humanPlayers = players.filter(p => !p.isBot);
          const queuedSpectators = getQueuedSpectators();
          const canQueue = (humanPlayers.length + queuedSpectators.length) < 8;
          const queuePosition = canQueue ? (queuedSpectators.length + 1) : null;
          const sessionToken = crypto.randomBytes(16).toString('hex');
          joinedSpectator = {
            id: nextPlayerId++,
            name: cleanName,
            carModel: requestedModel,
            ws,
            sessionToken,
            queued: canQueue,
            lastSentQueuePosition: queuePosition,
            joinedAt: Date.now(),
            onPromoted: (player) => {
              joinedSpectator = null;
              joinedPlayer = player;
            }
          };
          clearUnjoinedTimer();
          spectators.push(joinedSpectator);
          refreshOpenWs();
          sendTo(ws, {
            type: 'spectatorWelcome',
            id: joinedSpectator.id,
            name: joinedSpectator.name,
            queued: joinedSpectator.queued,
            queuePosition,
            roomFull: !joinedSpectator.queued,
            phase: gamePhase,
            sessionToken,
            spectatorCount: spectators.length,
            queuedCount: getQueuedSpectators().length,
            maxPlayers: 8
          });
          if (trackData) sendRaw(ws, getTrackMsgJson(trackData));
          sendTo(ws, buildRaceMetaPayload());
          if (gamePhase === 'countdown' || gamePhase === 'race' || gamePhase === 'finish') {
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(buildFullStateJson());
              ws.needsFullState = false;
            }
          }
          if (gamePhase === 'finish') {
            sendTo(ws, { type: 'finish', mode: gameMode, results: lastResults, spectating: true });
          } else if (gamePhase === 'qualPause') {
            const remainingMs = qualPauseEndAt > 0 ? Math.max(0, qualPauseEndAt - Date.now()) : QUAL_PAUSE_MS;
            sendTo(ws, { type: 'qualFinish', results: lastQualResults, pauseMs: remainingMs, spectating: true });
          }
          return;
        }
        const humanPlayers = players.filter(p => !p.isBot);
        if (humanPlayers.length >= 8) { sendTo(ws, { type: 'error', message: 'Lobby je plná (maximálně 8 hráčů).' }); return; }
        const usedModels = new Set(humanPlayers.map(p => p.carModel));
        const usedHumanColors = new Set(humanPlayers.map(p => p.color));
        const carModel = requestedModel || (CAR_MODELS.find(m => !usedModels.has(m.id)) || CAR_MODELS[humanPlayers.length % CAR_MODELS.length]).id;
        const color = pickCarModelColor(carModel, humanPlayers.length, usedHumanColors);
        const sessionToken = crypto.randomBytes(16).toString('hex');
        const hasActiveHost = players.some(p => p.isHost && (isConnectedHuman(p) || isHostInGrace(p.id)));
        const shouldBeHost = !hasActiveHost;
        if (shouldBeHost) {
          clearHostGraceTimer();
          hostEditingTrack = false;
          for (const p of players) {
            if (p.isHost && !isConnectedHuman(p)) p.wasHostBeforeDisconnect = true;
            p.isHost = false;
          }
        }
        joinedPlayer = {
          id: nextPlayerId++, name: cleanName, color, carModel, isHost: shouldBeHost,
          isBot: false, ws, car: null, inputHeading: 0, inputGas: false,
          sessionToken, reconnectTimer: null, disconnectedAt: null, drawLimiter,
          lostHostTo: null, wasHostBeforeDisconnect: false
        };
        clearUnjoinedTimer();
        players.push(joinedPlayer);
        if (humanPlayers.length + 1 + botCountTarget > 8) botCountTarget = Math.max(0, 8 - (humanPlayers.length + 1));
        syncBots();
        sendTo(ws, {
          type: 'welcome', id: joinedPlayer.id, isHost: joinedPlayer.isHost, color: joinedPlayer.color,
          carModel: joinedPlayer.carModel, name: joinedPlayer.name, sessionToken
        });
        if (trackData) sendRaw(ws, getTrackMsgJson(trackData));
        broadcastLobby();
        return;
      }

      if (joinedSpectator) {
        if (msg.type === 'leave') {
          const departingSpec = joinedSpectator;
          joinedSpectator = null;
          departingSpec.ws = null;
          removeSpectator(departingSpec);
          clearUnjoinedTimer();
          if (typeof ws.close === 'function' && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
            ws.close(1000, 'Left');
          }
        }
        return;
      }

      if (!joinedPlayer) { sendTo(ws, { type: 'error', message: 'Nejprve se musíš připojit do lobby.' }); return; }
      if (msg.type === 'input') {
        if (typeof msg.heading === 'number' && Number.isFinite(msg.heading)) joinedPlayer.inputHeading = normalizeAngle(msg.heading);
        joinedPlayer.inputGas = Boolean(msg.gas);
        return;
      }
      if (msg.type === 'carModel' && gamePhase === 'lobby' && VALID_CAR_MODELS.includes(msg.carModel)) {
        const usedHumanColors = new Set(players.filter(p => !p.isBot && p.id !== joinedPlayer.id).map(p => p.color));
        joinedPlayer.carModel = msg.carModel;
        joinedPlayer.color = pickCarModelColor(msg.carModel, joinedPlayer.id, usedHumanColors);
        syncBots();
        broadcastLobby();
        return;
      }
      if (msg.type === 'leave') {
        const departing = joinedPlayer;
        joinedPlayer = null;
        departing.ws = null;
        if (departing.isHost) {
          clearHostGraceTimer();
          hostEditingTrack = false;
        }
        removeDisconnectedPlayer(departing, { reason: 'leave' });
        clearUnjoinedTimer();
        if (typeof ws.close === 'function' && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          ws.close(1000, 'Left');
        }
        return;
      }
      if (!joinedPlayer.isHost) {
        if (msg.type === 'draw' || msg.type === 'presetTrack') {
          sendTo(ws, {
            type: 'trackError',
            errors: ['Oprávnění hostitele převzal jiný hráč. Trať teď nemůžeš uložit.']
          });
        }
        return;
      }
      if (msg.type === 'toLobby') {
        clearQualTimer(); clearFinishBeatTimer(); setGamePhase('lobby'); hostEditingTrack = false; isQualifyingRace = false; qualifyingOrder = null; lastQualResults = []; promoteQueuedSpectators(); syncBots(); broadcastLobby();
        return;
      }
      if (gamePhase !== 'lobby') return;

      if (msg.type === 'bots' && Number.isFinite(Number(msg.count))) {
        botCountTarget = Math.max(0, Math.min(8 - players.filter(p => !p.isBot).length, Math.floor(Number(msg.count))));
        syncBots(); broadcastLobby();
      } else if (msg.type === 'botDifficulty' && VALID_BOT_DIFFICULTIES.includes(msg.difficulty)) {
        botDifficulty = msg.difficulty; syncBots(); broadcastLobby();
      } else if (msg.type === 'editingTrack') {
        hostEditingTrack = Boolean(msg.editing); broadcastLobby();
      } else if (msg.type === 'mode' && VALID_MODES.includes(msg.mode)) {
        gameMode = msg.mode; broadcastLobby();
      } else if (msg.type === 'speed' && VALID_SPEEDS.includes(msg.speed)) {
        gameSpeed = msg.speed; broadcastLobby();
      } else if (msg.type === 'weather' && VALID_WEATHERS.includes(msg.weather)) {
        gameWeather = msg.weather; broadcastLobby();
      } else if (msg.type === 'biome' && VALID_BIOMES.includes(msg.biome)) {
        gameBiome = msg.biome; broadcastLobby();
      } else if (msg.type === 'qualifying') {
        qualifyingEnabled = Boolean(msg.qualifying); broadcastLobby();
      } else if (msg.type === 'mapSize' && isValidMapSize(msg.mapSize)) {
        if (msg.mapSize === mapSize) return;
        if (!getPlayerDrawLimiter(joinedPlayer, drawLimiter).take()) {
          sendTo(ws, { type: 'trackError', errors: ['Příliš mnoho požadavků na změnu tratě. Počkej chvíli.'] });
          return;
        }
        const prevMapSize = mapSize;
        const prevWorldW = worldW;
        const prevWorldH = worldH;
        const prevTrack = trackData;
        const prevTrackSource = activeTrackSource;
        let showCustomFallbackInfo = false;
        try {
          mapSize = msg.mapSize;
          worldW = MAP_SIZES[mapSize].w;
          worldH = MAP_SIZES[mapSize].h;
          let rebuilt = null;
          if (activeTrackSource && activeTrackSource.type === 'preset' && isValidPresetKey(activeTrackSource.key)) {
            rebuilt = getCachedPresetTrack(activeTrackSource.key, mapSize);
          } else if (activeTrackSource && activeTrackSource.type === 'custom' && Array.isArray(activeTrackSource.normalized) && activeTrackSource.normalized.length >= 3) {
            const scaledPoints = activeTrackSource.normalized.map(p => ({ x: p.x * worldW, y: p.y * worldH }));
            rebuilt = buildAndValidateTrack(scaledPoints);
          }
          if (rebuilt && rebuilt.ok) {
            trackData = rebuilt.track;
          } else {
            const wasCustom = Boolean(activeTrackSource && activeTrackSource.type === 'custom');
            const fallback = getCachedPresetTrack(DEFAULT_PRESET_KEY, mapSize);
            if (fallback.ok) {
              trackData = fallback.track;
              activeTrackSource = { type: 'preset', key: DEFAULT_PRESET_KEY };
            } else {
              trackData = null;
              activeTrackSource = null;
            }
            if (wasCustom) showCustomFallbackInfo = true;
          }
        } catch (err) {
          mapSize = prevMapSize;
          worldW = prevWorldW;
          worldH = prevWorldH;
          trackData = prevTrack;
          activeTrackSource = prevTrackSource;
          console.error('Failed to resize map track:', err);
          sendTo(ws, { type: 'trackError', errors: ['Trať se nepodařilo upravit pro novou velikost mapy.'] });
          return;
        }
        if (showCustomFallbackInfo) {
          sendTo(ws, { type: 'lobbyInfo', message: 'Vlastní trať se pro novou velikost mapy nevešla, byl načten výchozí okruh Monza.' });
        }
        if (trackData) {
          refreshOpenWs();
          if (openWsList.length > 0) broadcastRaw(getTrackMsgJson(trackData));
        }
        broadcastLobby();
      } else if (msg.type === 'presetTrack') {
        if (!getPlayerDrawLimiter(joinedPlayer, drawLimiter).take()) {
          sendTo(ws, { type: 'trackError', errors: ['Příliš mnoho požadavků na změnu tratě. Počkej chvíli.'] });
          return;
        }
        if (!isValidPresetKey(msg.preset)) {
          sendTo(ws, { type: 'trackError', errors: ['Neznámý přednastavený okruh.'] });
          return;
        }
        const prevTrack = trackData;
        const prevTrackSource = activeTrackSource;
        try {
          const v = getCachedPresetTrack(msg.preset, mapSize);
          if (!v.ok) { sendTo(ws, { type: 'trackError', errors: v.errors }); return; }
          trackData = v.track;
          activeTrackSource = { type: 'preset', key: msg.preset };
        } catch (err) {
          trackData = prevTrack;
          activeTrackSource = prevTrackSource;
          console.error('Failed to build preset track:', err);
          sendTo(ws, { type: 'trackError', errors: ['Přednastavený okruh se nepodařilo načíst.'] });
          return;
        }
        hostEditingTrack = false;
        refreshOpenWs();
        if (openWsList.length > 0) broadcastRaw(getTrackMsgJson(trackData));
        broadcastLobby();
      } else if (msg.type === 'draw') {
        if (!getPlayerDrawLimiter(joinedPlayer, drawLimiter).take()) {
          sendTo(ws, { type: 'trackError', errors: ['Příliš mnoho požadavků na změnu tratě. Počkej chvíli.'] });
          return;
        }
        const prevMapSize = mapSize;
        const prevWorldW = worldW;
        const prevWorldH = worldH;
        const prevTrack = trackData;
        const prevTrackSource = activeTrackSource;
        const restorePrevDrawState = () => {
          mapSize = prevMapSize;
          worldW = prevWorldW;
          worldH = prevWorldH;
          trackData = prevTrack;
          activeTrackSource = prevTrackSource;
        };
        try {
          if (msg.mapSize !== undefined && isValidMapSize(msg.mapSize) && msg.mapSize !== mapSize) {
            mapSize = msg.mapSize;
            worldW = MAP_SIZES[mapSize].w;
            worldH = MAP_SIZES[mapSize].h;
          }
          const v = buildAndValidateTrack(msg.raw);
          if (!v.ok) {
            restorePrevDrawState();
            sendTo(ws, { type: 'trackError', errors: v.errors });
            return;
          }
          const normalized = [];
          for (let i = 0; i < msg.raw.length; i++) {
            const p = msg.raw[i];
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
              normalized.push({ x: p.x / worldW, y: p.y / worldH });
            }
          }
          trackData = v.track;
          const meta = sanitizeTrackMeta(msg.trackMeta, joinedPlayer ? joinedPlayer.name : null);
          activeTrackSource = {
            type: 'custom',
            normalized,
            trackId: meta.trackId,
            name: meta.name || 'Vlastní trať',
            ownerName: meta.ownerName
          };
        } catch (err) {
          restorePrevDrawState();
          console.error('Failed to validate or index drawn track:', err);
          sendTo(ws, { type: 'trackError', errors: ['Trať se nepodařilo zpracovat. Zkus ji nakreslit znovu.'] });
          return;
        }
        hostEditingTrack = false;
        refreshOpenWs();
        if (openWsList.length > 0) broadcastRaw(getTrackMsgJson(trackData));
        broadcastLobby();
      } else if (msg.type === 'trackMeta') {
        if (trackData && activeTrackSource && activeTrackSource.type === 'custom') {
          const meta = sanitizeTrackMeta(msg.trackMeta, activeTrackSource.ownerName || (joinedPlayer ? joinedPlayer.name : null));
          activeTrackSource = {
            ...activeTrackSource,
            trackId: meta.trackId !== null ? meta.trackId : activeTrackSource.trackId,
            name: meta.name || activeTrackSource.name || 'Vlastní trať',
            ownerName: meta.ownerName !== null ? meta.ownerName : activeTrackSource.ownerName
          };
          broadcastLobby();
        }
      } else if (msg.type === 'start') {
        syncBots();
        if (players.length < 1) return sendTo(ws, { type: 'error', message: 'Pro odstartování závodu je potřeba alespoň 1 hráč.' });
        if (players.length === 1 && gameMode !== 'time') return sendTo(ws, { type: 'error', message: 'Při 1 vozidle je možná jen Časovka. Přidej AI boty nebo zvol Časovku.' });
        if (!trackData) return sendTo(ws, { type: 'error', message: 'Před startem závodu musí hostitel nakreslit trať.' });
        hostEditingTrack = false;
        isQualifyingRace = Boolean(qualifyingEnabled) && players.length >= 2;
        qualifyingOrder = null; setGamePhase('countdown');
        setupRaceStart(null); broadcastLobby(); broadcast(buildRaceMetaPayload()); broadcastState();
      }
    });

    ws.on('close', () => {
      clearUnjoinedTimer();
      if (joinedSpectator) {
        const departingSpec = joinedSpectator;
        joinedSpectator = null;
        if (departingSpec.ws === ws) {
          departingSpec.ws = null;
          removeSpectator(departingSpec);
        }
        return;
      }
      if (!joinedPlayer) return;
      if (joinedPlayer.ws !== ws) return; // Already superseded by a reconnected socket
      const inActiveRace = gamePhase === 'countdown' || gamePhase === 'race' || gamePhase === 'qualPause';
      const graceMs = inActiveRace ? RECONNECT_GRACE_MS : LOBBY_RECONNECT_GRACE_MS;
      joinedPlayer.ws = null;
      joinedPlayer.inputGas = false;
      joinedPlayer.disconnectedAt = Date.now();
      if (joinedPlayer.isHost) {
        hostEditingTrack = false;
        joinedPlayer.wasHostBeforeDisconnect = true;
      }
      if (!inActiveRace && joinedPlayer.isHost) {
        const hasOtherConnectedHuman = players.some(p => p.id !== joinedPlayer.id && isConnectedHuman(p));
        if (hasOtherConnectedHuman) {
          startHostGraceTimer(joinedPlayer);
        }
      }
      refreshOpenWs();
      if (!inActiveRace) broadcastLobby();
      const target = joinedPlayer;
      if (target.reconnectTimer) { clearTimeout(target.reconnectTimer); target.reconnectTimer = null; }
      target.reconnectTimer = setTimeout(() => {
        target.reconnectTimer = null;
        if (!target.ws) removeDisconnectedPlayer(target);
      }, graceMs);
      target.reconnectTimer.unref();
    });
  }

  return {
    buildAndValidateTrack, nearestTrackIdx, findNearestTrackPoint, setupRaceStart, stepPhysics, broadcastState, broadcastLobby,
    syncBots, updateCarRankings, checkRaceEndConditions, finishRace, finishQualifying, handleConnection, clearQualTimer,
    clearFinishBeatTimer, clearAllReconnectTimers, clearAllUnjoinedTimers, canLoadCloudTrack, loadCloudTrack,
    getPhase: () => gamePhase,
    getState: () => ({
      worldW, worldH, players, spectators, maxSpectators, botCountTarget, botDifficulty, gameMode, gameSpeed, gameWeather, gameBiome, mapSize,
      qualifyingEnabled, isQualifyingRace, qualifyingOrder, gamePhase, hostEditingTrack, trackData, activePreset: getActivePreset(), activeTrack: getActiveTrackMeta(), countdownT, raceTime, currentEliminationLap, lastResults, lastQualResults,
      finishBeatPending: finishBeatTimer !== null || finishBeatRemainingSec > 0
    }),
    setConfig: (patch) => {
      if (isValidMapSize(patch.mapSize)) { mapSize = patch.mapSize; worldW = MAP_SIZES[mapSize].w; worldH = MAP_SIZES[mapSize].h; }
      if (patch.trackData !== undefined) { trackData = patch.trackData; if (!trackData) activeTrackSource = null; if (trackData && !trackData._spatial) buildTrackSpatialIndex(trackData, worldW, worldH); }
      if (patch.players !== undefined) { players = patch.players; refreshOpenWs(); resetBroadcastTracking(); }
      if (patch.botCountTarget !== undefined) botCountTarget = patch.botCountTarget;
      if (patch.botDifficulty !== undefined) botDifficulty = patch.botDifficulty;
      if (patch.gameMode !== undefined) gameMode = patch.gameMode;
      if (patch.gameSpeed !== undefined) gameSpeed = patch.gameSpeed;
      if (patch.gameWeather !== undefined) gameWeather = patch.gameWeather;
      if (patch.gameBiome !== undefined) gameBiome = patch.gameBiome;
      if (patch.qualifyingEnabled !== undefined) qualifyingEnabled = patch.qualifyingEnabled;
      if (patch.isQualifyingRace !== undefined) isQualifyingRace = patch.isQualifyingRace;
      if (patch.gamePhase !== undefined) setGamePhase(patch.gamePhase);
      if (patch.countdownT !== undefined) countdownT = patch.countdownT;
      if (patch.raceTime !== undefined) raceTime = patch.raceTime;
    }
  };
}

// Supabase REST + Auth helper (uses built-in crypto & fetch, zero external npm dependencies)
const ALLOWED_JWT_ALGS = new Set(['ES256', 'RS256', 'EdDSA', 'HS256']);
const ASYMMETRIC_JWT_ALGS = new Set(['ES256', 'RS256', 'EdDSA']);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const BASE64URL_OPT_RE = /^[A-Za-z0-9_-]*$/;
const DEFAULT_JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const DEFAULT_FALLBACK_CACHE_TTL_MS = 30 * 1000;
const DEFAULT_FALLBACK_CACHE_MAX_ENTRIES = 512;
const DEFAULT_PUBLIC_TRACKS_CACHE_TTL_MS = 15 * 1000;
const DEFAULT_PUBLIC_TRACK_DETAIL_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_PUBLIC_TRACK_DETAIL_CACHE_MAX_ENTRIES = 128;
const PUBLIC_TRACKS_CACHE_CONTROL = 'public, max-age=15, stale-while-revalidate=30';
const PUBLIC_TRACK_DETAIL_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=60';
const DEFAULT_SUPABASE_FETCH_TIMEOUT_MS = 5000;

function normalizeSupabaseUser(id, email, userMetadata) {
  const meta = (userMetadata && typeof userMetadata === 'object') ? userMetadata : {};
  const rawEmail = typeof email === 'string' ? email : '';
  const rawName = (typeof meta.full_name === 'string' && meta.full_name)
    || (typeof meta.name === 'string' && meta.name)
    || (rawEmail ? rawEmail.split('@')[0] : 'Hráč');
  const name = Array.from(String(rawName).trim()).slice(0, 20).join('') || 'Hráč';
  return { id, email: rawEmail, name };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeBase64UrlJson(segment) {
  try {
    const text = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function decodeJwtSub(bearerToken) {
  if (typeof bearerToken !== 'string' || !bearerToken || bearerToken.length > 16384) return null;
  const parts = bearerToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;
  if (!BASE64URL_RE.test(headerB64) || !BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) return null;
  const payload = decodeBase64UrlJson(payloadB64);
  if (!payload || typeof payload.sub !== 'string') return null;
  return UUID_RE.test(payload.sub) ? payload.sub : null;
}

function parseJwkKeyEntry(jwk) {
  if (!jwk || typeof jwk !== 'object') return null;
  if (jwk.use && jwk.use !== 'sig') return null;
  if (jwk.kty !== 'EC' && jwk.kty !== 'RSA' && jwk.kty !== 'OKP') return null;
  try {
    const keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (keyObject.type !== 'public') return null;
    return {
      kid: typeof jwk.kid === 'string' ? jwk.kid : null,
      alg: typeof jwk.alg === 'string' ? jwk.alg : null,
      kty: jwk.kty,
      keyObject
    };
  } catch {
    return null;
  }
}

function isJwkCompatibleWithAlg(entry, alg) {
  if (entry.alg && entry.alg !== alg) return false;
  const keyType = entry.keyObject.asymmetricKeyType;
  if (alg === 'ES256') {
    const details = entry.keyObject.asymmetricKeyDetails;
    return entry.kty === 'EC' && keyType === 'ec' && details && details.namedCurve === 'prime256v1';
  }
  if (alg === 'RS256') {
    return entry.kty === 'RSA' && keyType === 'rsa';
  }
  if (alg === 'EdDSA') {
    return entry.kty === 'OKP' && (keyType === 'ed25519' || keyType === 'ed448');
  }
  return false;
}

function verifyAsymmetricSignature(alg, signingInputBuf, sigBuf, keyObject) {
  try {
    if (alg === 'ES256') {
      return crypto.verify('sha256', signingInputBuf, { key: keyObject, dsaEncoding: 'ieee-p1363' }, sigBuf);
    }
    if (alg === 'RS256') {
      return crypto.verify('sha256', signingInputBuf, keyObject, sigBuf);
    }
    if (alg === 'EdDSA') {
      return crypto.verify(null, signingInputBuf, keyObject, sigBuf);
    }
    return false;
  } catch {
    return false;
  }
}

function createSupabaseClient(env = process.env, options = {}) {
  const url = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = env.SUPABASE_ANON_KEY || '';
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const jwtSecret = (env.SUPABASE_JWT_SECRET || '').trim();
  const enabled = Boolean(url && anonKey);
  const expectedIss = `${url}/auth/v1`;

  const jwksCacheTtlMs = Number.isFinite(options.jwksCacheTtlMs) ? options.jwksCacheTtlMs : DEFAULT_JWKS_CACHE_TTL_MS;
  const jwksRefreshCooldownMs = Number.isFinite(options.jwksRefreshCooldownMs) ? options.jwksRefreshCooldownMs : DEFAULT_JWKS_REFRESH_COOLDOWN_MS;
  const fallbackCacheTtlMs = Number.isFinite(options.fallbackCacheTtlMs) ? options.fallbackCacheTtlMs : DEFAULT_FALLBACK_CACHE_TTL_MS;
  const fallbackCacheMaxEntries = Number.isFinite(options.fallbackCacheMaxEntries) && options.fallbackCacheMaxEntries > 0
    ? Math.floor(options.fallbackCacheMaxEntries)
    : DEFAULT_FALLBACK_CACHE_MAX_ENTRIES;
  const envFetchTimeoutMs = env.SUPABASE_FETCH_TIMEOUT_MS !== undefined ? Number(env.SUPABASE_FETCH_TIMEOUT_MS) : NaN;
  const fetchTimeoutMs = Number.isFinite(options.fetchTimeoutMs) && options.fetchTimeoutMs > 0
    ? options.fetchTimeoutMs
    : (Number.isFinite(envFetchTimeoutMs) && envFetchTimeoutMs > 0 ? envFetchTimeoutMs : DEFAULT_SUPABASE_FETCH_TIMEOUT_MS);

  let jwksKeys = null;
  let jwksFetchedAt = 0;
  let jwksLastForcedRefreshAt = 0;
  let jwksInflight = null;

  // Bounded short-TTL cache keyed by SHA-256 hash of bearer token (never stores raw tokens)
  const fallbackCache = new Map();
  // In-flight remote auth verification deduplication map keyed by SHA-256 tokenHash
  const verifyInflight = new Map();

  function getCachedFallbackUser(tokenHash) {
    const entry = fallbackCache.get(tokenHash);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      fallbackCache.delete(tokenHash);
      return null;
    }
    // Refresh LRU order
    fallbackCache.delete(tokenHash);
    fallbackCache.set(tokenHash, entry);
    return { ...entry.user };
  }

  function setCachedFallbackUser(tokenHash, user, maxExpiresAt) {
    if (fallbackCacheTtlMs <= 0) return;
    const now = Date.now();
    const ttlExpiry = now + fallbackCacheTtlMs;
    const expiresAt = Number.isFinite(maxExpiresAt) ? Math.min(ttlExpiry, maxExpiresAt) : ttlExpiry;
    if (expiresAt <= now) return;

    if (fallbackCache.has(tokenHash)) {
      fallbackCache.delete(tokenHash);
    } else if (fallbackCache.size >= fallbackCacheMaxEntries) {
      for (const [k, v] of fallbackCache) {
        if (now >= v.expiresAt) fallbackCache.delete(k);
        if (fallbackCache.size < fallbackCacheMaxEntries) break;
      }
      while (fallbackCache.size >= fallbackCacheMaxEntries) {
        const oldestKey = fallbackCache.keys().next().value;
        if (oldestKey === undefined) break;
        fallbackCache.delete(oldestKey);
      }
    }
    fallbackCache.set(tokenHash, { user: { ...user }, expiresAt });
  }

  async function loadJwks(force = false) {
    const now = Date.now();
    if (!force && jwksKeys && (now - jwksFetchedAt) < jwksCacheTtlMs) {
      return jwksKeys;
    }
    if (jwksInflight) {
      return jwksInflight;
    }
    jwksInflight = (async () => {
      try {
        const res = await fetch(`${url}/auth/v1/.well-known/jwks.json`, {
          headers: { apikey: anonKey },
          signal: AbortSignal.timeout(fetchTimeoutMs)
        });
        if (!res.ok) return jwksKeys;
        const body = await res.json();
        if (!body || !Array.isArray(body.keys)) return jwksKeys;
        const parsed = [];
        for (const jwk of body.keys) {
          const entry = parseJwkKeyEntry(jwk);
          if (entry) parsed.push(entry);
        }
        jwksKeys = parsed;
        jwksFetchedAt = Date.now();
        return jwksKeys;
      } catch {
        return jwksKeys;
      } finally {
        jwksInflight = null;
      }
    })();
    return jwksInflight;
  }

  async function verifyUserRemote(bearerToken, maxExpiresAt) {
    const tokenHash = crypto.createHash('sha256').update(bearerToken).digest('hex');
    const cached = getCachedFallbackUser(tokenHash);
    if (cached) return cached;

    const existing = verifyInflight.get(tokenHash);
    if (existing) {
      const user = await existing;
      return user ? { ...user } : null;
    }

    const promise = (async () => {
      try {
        const res = await fetch(`${url}/auth/v1/user`, {
          headers: { apikey: anonKey, Authorization: `Bearer ${bearerToken}` },
          signal: AbortSignal.timeout(fetchTimeoutMs)
        });
        if (!res.ok) return null;
        const user = await res.json();
        if (!user || !user.id) return null;
        const normalized = normalizeSupabaseUser(user.id, user.email, user.user_metadata);
        setCachedFallbackUser(tokenHash, normalized, maxExpiresAt);
        return normalized;
      } catch {
        return null;
      } finally {
        verifyInflight.delete(tokenHash);
      }
    })();

    verifyInflight.set(tokenHash, promise);
    const user = await promise;
    return user ? { ...user } : null;
  }

  function validateJwtClaims(payload) {
    const nowSec = Date.now() / 1000;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec >= payload.exp) {
      return false;
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec < payload.nbf) {
        return false;
      }
    }
    if (payload.iss !== expectedIss) {
      return false;
    }
    const audValid = payload.aud === 'authenticated'
      || (Array.isArray(payload.aud) && payload.aud.includes('authenticated'));
    if (!audValid) {
      return false;
    }
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      return false;
    }
    return true;
  }

  async function verifyUser(bearerToken, { allowRlsPassThrough = false } = {}) {
    if (!enabled || typeof bearerToken !== 'string' || !bearerToken) return null;
    if (bearerToken.length > 16384) return null;

    const parts = bearerToken.split('.');
    // Non-3-part tokens are treated as opaque tokens (fallback to cached /auth/v1/user)
    if (parts.length !== 3) {
      return verifyUserRemote(bearerToken);
    }

    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !BASE64URL_RE.test(headerB64) || !BASE64URL_RE.test(payloadB64) || !BASE64URL_OPT_RE.test(sigB64)) {
      return null;
    }

    const header = decodeBase64UrlJson(headerB64);
    const payload = decodeBase64UrlJson(payloadB64);
    if (!header || !payload) return null;

    const alg = header.alg;
    if (typeof alg !== 'string' || !ALLOWED_JWT_ALGS.has(alg)) {
      return null;
    }
    if (!sigB64) {
      return null;
    }

    // For RLS-enforced read routes when local HS256 secret is unset, decode UUID sub locally
    // so PostgREST validates the JWT & RLS in a single round-trip without calling /auth/v1/user.
    if (alg === 'HS256' && !jwtSecret && allowRlsPassThrough) {
      const sub = decodeJwtSub(bearerToken);
      if (sub) {
        return normalizeSupabaseUser(sub, payload.email, payload.user_metadata);
      }
      return verifyUserRemote(bearerToken, typeof payload.exp === 'number' ? payload.exp * 1000 : undefined);
    }

    if (!validateJwtClaims(payload)) {
      return null;
    }

    const signingInput = `${headerB64}.${payloadB64}`;
    const sigBuf = Buffer.from(sigB64, 'base64url');
    if (sigBuf.length === 0) return null;

    if (alg === 'HS256') {
      if (!jwtSecret) {
        return verifyUserRemote(bearerToken, payload.exp * 1000);
      }
      const expectedSig = crypto.createHmac('sha256', jwtSecret).update(signingInput).digest();
      if (sigBuf.length !== expectedSig.length || !crypto.timingSafeEqual(sigBuf, expectedSig)) {
        return null;
      }
      return normalizeSupabaseUser(payload.sub, payload.email, payload.user_metadata);
    }

    if (ASYMMETRIC_JWT_ALGS.has(alg)) {
      const kid = typeof header.kid === 'string' && header.kid ? header.kid : null;
      let keys = await loadJwks(false);

      // If JWKS is completely unavailable (no keys loaded), pass through to PostgREST RLS on read routes
      // or fall back to cached /auth/v1/user on write routes.
      if (!keys || keys.length === 0) {
        if (allowRlsPassThrough) {
          const sub = decodeJwtSub(bearerToken);
          if (sub) {
            return normalizeSupabaseUser(sub, payload.email, payload.user_metadata);
          }
        }
        return verifyUserRemote(bearerToken, payload.exp * 1000);
      }

      const selectCandidates = (keyList) => {
        if (kid) {
          return keyList.filter((entry) => entry.kid === kid && isJwkCompatibleWithAlg(entry, alg));
        }
        return keyList.filter((entry) => isJwkCompatibleWithAlg(entry, alg));
      };

      let candidates = selectCandidates(keys);

      // Unknown kid: force at most one JWKS refresh per cooldown window and retry
      if (candidates.length === 0 && kid) {
        const now = Date.now();
        if ((now - jwksLastForcedRefreshAt) >= jwksRefreshCooldownMs) {
          jwksLastForcedRefreshAt = now;
          keys = await loadJwks(true);
          if (keys && keys.length > 0) {
            candidates = selectCandidates(keys);
          }
        }
      }

      if (candidates.length === 0) {
        return null;
      }

      const signingInputBuf = Buffer.from(signingInput, 'utf8');
      for (const entry of candidates) {
        if (verifyAsymmetricSignature(alg, signingInputBuf, sigBuf, entry.keyObject)) {
          return normalizeSupabaseUser(payload.sub, payload.email, payload.user_metadata);
        }
      }
      return null;
    }

    return null;
  }

  async function rest(pathAndQuery, { method = 'GET', body, token, prefer, useServiceRole = false } = {}) {
    if (!enabled) throw new Error('Supabase není nakonfigurováno.');
    if (useServiceRole && !serviceKey) {
      throw new Error('Supabase service role klíč není nakonfigurován.');
    }
    const apiKey = useServiceRole ? serviceKey : anonKey;
    const authToken = useServiceRole ? serviceKey : (token || anonKey);
    const headers = {
      apikey: apiKey,
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json'
    };
    if (prefer) headers.Prefer = prefer;
    let res;
    let text;
    try {
      res = await fetch(`${url}/rest/v1/${pathAndQuery}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(fetchTimeoutMs)
      });
      text = await res.text();
    } catch (fetchErr) {
      const isTimeout = Boolean(
        fetchErr
        && (fetchErr.name === 'TimeoutError'
          || (fetchErr.cause && fetchErr.cause.name === 'TimeoutError'))
      );
      const err = new Error(isTimeout ? 'Supabase REST timeout' : 'Supabase REST network error');
      err.status = isTimeout ? 504 : 502;
      err.expose = false;
      err.upstreamMethod = method;
      err.upstreamPath = String(pathAndQuery).split('?')[0];
      err.cause = fetchErr;
      throw err;
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const upstreamStatus = res.status;
      const mappedStatus = upstreamStatus >= 500 ? 502 : (upstreamStatus >= 400 && upstreamStatus < 500 ? upstreamStatus : 502);
      const err = new Error(`Supabase REST error (HTTP ${upstreamStatus})`);
      err.status = mappedStatus;
      err.expose = false;
      err.upstreamStatus = upstreamStatus;
      err.upstreamMethod = method;
      err.upstreamPath = String(pathAndQuery).split('?')[0];
      if (data && typeof data === 'object') {
        err.upstreamDetails = {
          code: data.code,
          message: data.message,
          error_description: data.error_description,
          hint: data.hint,
          details: data.details
        };
      } else if (typeof data === 'string' && data) {
        err.upstreamDetails = data.slice(0, 500);
      }
      throw err;
    }
    return data;
  }

  return { enabled, url, anonKey, verifyUser, rest };
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(Object.assign(new Error('Tělo požadavku je příliš velké.'), { status: 413, expose: true }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(Object.assign(new Error('Neplatný JSON.'), { status: 400, expose: true }));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(Object.assign(new Error('Neplatný JSON objekt.'), { status: 400, expose: true }));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
});

const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';
const SVG_CSP_HEADER_VALUE = "default-src 'none'; frame-ancestors 'none'; sandbox";

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  const xfp = req.headers && req.headers['x-forwarded-proto'];
  if (typeof xfp === 'string') {
    const firstProto = xfp.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return true;
  }
  return false;
}

function withSecurityHeaders(req, headers = {}) {
  const merged = { ...BASE_SECURITY_HEADERS, ...headers };
  if (isHttpsRequest(req)) {
    merged['Strict-Transport-Security'] = HSTS_HEADER_VALUE;
  }
  return merged;
}

function computeInlineBlockHashes(htmlText, tagName) {
  const hashes = [];
  const re = new RegExp(`<${tagName}(\\b[^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  let match;
  while ((match = re.exec(htmlText)) !== null) {
    const attrs = match[1] || '';
    if (tagName === 'script' && /\bsrc\s*=/i.test(attrs)) continue;
    const content = match[2].replace(/\r\n?/g, '\n');
    const hash = crypto.createHash('sha256').update(content, 'utf8').digest('base64');
    hashes.push(`'sha256-${hash}'`);
  }
  return hashes;
}

function buildHtmlCsp(htmlCache, sb) {
  const scriptSources = ["'self'", ...(htmlCache && htmlCache.scriptHashes ? htmlCache.scriptHashes : [])];
  const styleSources = ["'self'", ...(htmlCache && htmlCache.styleHashes ? htmlCache.styleHashes : [])];
  const connectSources = ["'self'", 'ws:', 'wss:'];
  if (sb && sb.enabled && sb.url) {
    try {
      const origin = new URL(sb.url).origin;
      if (origin && origin !== 'null' && !connectSources.includes(origin)) {
        connectSources.push(origin);
      }
    } catch {}
  }
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    `script-src ${scriptSources.join(' ')}`,
    `style-src ${styleSources.join(' ')}`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src ${connectSources.join(' ')}`
  ].join('; ');
}

function negotiateJsonEncoding(req) {
  const raw = req && req.headers ? req.headers['accept-encoding'] : '';
  const ae = Array.isArray(raw) ? raw.join(',') : (typeof raw === 'string' ? raw : '');
  if (!ae) return 'identity';
  let brQ = 0;
  let gzipQ = 0;
  for (const part of ae.split(',')) {
    const [encRaw, ...params] = part.trim().toLowerCase().split(';');
    const enc = encRaw.trim();
    if (enc !== 'br' && enc !== 'gzip') continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q\s*=\s*([0-9.]+)$/);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (enc === 'br' && q > brQ) brQ = q;
    if (enc === 'gzip' && q > gzipQ) gzipQ = q;
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return 'identity';
}

const DEFAULT_JSON_MIN_COMPRESS_BYTES = 1024;

function sendJson(req, res, status, obj, options = {}) {
  if (res.writableEnded || res.destroyed) return Promise.resolve();
  const isError = status >= 400;
  const cacheControl = !isError && typeof options.cacheControl === 'string' && options.cacheControl
    ? options.cacheControl
    : 'no-store';
  const useEtag = !isError && Boolean(options.etag);
  const allowCompress = options.compress !== false;
  const minCompressBytes = Number.isFinite(options.minCompressBytes) && options.minCompressBytes >= 0
    ? options.minCompressBytes
    : DEFAULT_JSON_MIN_COMPRESS_BYTES;
  const rawBuf = Buffer.from(JSON.stringify(obj), 'utf8');
  const shouldCompress = allowCompress && rawBuf.length >= minCompressBytes;
  const encoding = shouldCompress ? negotiateJsonEncoding(req) : 'identity';
  const vary = 'Accept-Encoding';

  let digest = null;
  let etag = null;
  if (useEtag) {
    digest = crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 24);
    etag = `"${digest}-${encoding}"`;
    if (matchesIfNoneMatch(req && req.headers && req.headers['if-none-match'], etag)) {
      res.writeHead(304, withSecurityHeaders(req, {
        'Cache-Control': cacheControl,
        ETag: etag,
        Vary: vary
      }));
      res.end();
      return Promise.resolve();
    }
  }

  const baseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    Vary: vary
  };

  if (encoding === 'identity') {
    const headers = etag ? { ...baseHeaders, ETag: etag } : baseHeaders;
    res.writeHead(status, withSecurityHeaders(req, headers));
    res.end(rawBuf);
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onCompressed = (err, compressed) => {
      if (res.writableEnded || res.destroyed) {
        resolve();
        return;
      }
      if (err) {
        const fallbackHeaders = digest !== null
          ? { ...baseHeaders, ETag: `"${digest}-identity"` }
          : baseHeaders;
        res.writeHead(status, withSecurityHeaders(req, fallbackHeaders));
        res.end(rawBuf);
        resolve();
        return;
      }
      const headers = { ...baseHeaders, 'Content-Encoding': encoding };
      if (etag) headers.ETag = etag;
      res.writeHead(status, withSecurityHeaders(req, headers));
      res.end(compressed);
      resolve();
    };

    try {
      if (encoding === 'br') {
        zlib.brotliCompress(rawBuf, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
          }
        }, onCompressed);
      } else {
        zlib.gzip(rawBuf, { level: 6 }, onCompressed);
      }
    } catch (err) {
      onCompressed(err);
    }
  });
}

function createPublicTrackDetailCacheEntry(track) {
  const raw = Buffer.from(JSON.stringify({ track }), 'utf8');
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return {
    track,
    raw,
    digest,
    etags: {
      br: `"${digest}-br"`,
      gzip: `"${digest}-gzip"`,
      identity: `"${digest}-identity"`
    },
    br: null,
    gzip: null,
    expiresAt: 0
  };
}

function sendCachedPublicTrackDetail(req, res, entry) {
  const encoding = negotiateJsonEncoding(req);
  const etag = entry.etags[encoding];
  if (matchesIfNoneMatch(req && req.headers && req.headers['if-none-match'], etag)) {
    res.writeHead(304, withSecurityHeaders(req, {
      'Cache-Control': PUBLIC_TRACK_DETAIL_CACHE_CONTROL,
      ETag: etag,
      Vary: 'Accept-Encoding'
    }));
    res.end();
    return;
  }

  let body = entry.raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': PUBLIC_TRACK_DETAIL_CACHE_CONTROL,
    Vary: 'Accept-Encoding',
    ETag: etag
  };
  if (encoding === 'br') {
    if (!entry.br) {
      entry.br = zlib.brotliCompressSync(entry.raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
        }
      });
    }
    body = entry.br;
    headers['Content-Encoding'] = 'br';
  } else if (encoding === 'gzip') {
    if (!entry.gzip) {
      entry.gzip = zlib.gzipSync(entry.raw, { level: 6 });
    }
    body = entry.gzip;
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(200, withSecurityHeaders(req, headers));
  res.end(body);
}

function createPublicTracksCacheEntry(tracks) {
  const raw = Buffer.from(JSON.stringify({ myTracks: [], publicTracks: tracks }), 'utf8');
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return {
    tracks,
    raw,
    digest,
    etags: {
      br: `"${digest}-br"`,
      gzip: `"${digest}-gzip"`,
      identity: `"${digest}-identity"`
    },
    br: null,
    gzip: null,
    expiresAt: 0
  };
}

function compressPublicTracksBufferAsync(entry, encoding) {
  const promiseKey = encoding === 'br' ? 'brPromise' : 'gzipPromise';
  if (entry[promiseKey]) return entry[promiseKey];
  const promise = new Promise((resolve) => {
    const onDone = (err, compressed) => {
      entry[promiseKey] = null;
      if (err || !compressed) {
        resolve(null);
        return;
      }
      entry[encoding] = compressed;
      resolve(compressed);
    };
    try {
      if (encoding === 'br') {
        zlib.brotliCompress(entry.raw, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
          }
        }, onDone);
      } else {
        zlib.gzip(entry.raw, { level: 6 }, onDone);
      }
    } catch (err) {
      onDone(err);
    }
  });
  entry[promiseKey] = promise;
  return promise;
}

function sendCachedPublicTracks(req, res, entry, cacheControl = PUBLIC_TRACKS_CACHE_CONTROL) {
  if (res.writableEnded || res.destroyed) return Promise.resolve();
  const encoding = negotiateJsonEncoding(req);
  const etag = entry.etags[encoding];
  if (matchesIfNoneMatch(req && req.headers && req.headers['if-none-match'], etag)) {
    res.writeHead(304, withSecurityHeaders(req, {
      'Cache-Control': cacheControl,
      ETag: etag,
      Vary: 'Accept-Encoding'
    }));
    res.end();
    return Promise.resolve();
  }

  const baseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding'
  };

  if (encoding === 'identity') {
    res.writeHead(200, withSecurityHeaders(req, { ...baseHeaders, ETag: etag }));
    res.end(entry.raw);
    return Promise.resolve();
  }

  const cached = entry[encoding];
  if (cached) {
    res.writeHead(200, withSecurityHeaders(req, { ...baseHeaders, 'Content-Encoding': encoding, ETag: etag }));
    res.end(cached);
    return Promise.resolve();
  }

  return compressPublicTracksBufferAsync(entry, encoding).then((compressed) => {
    if (res.writableEnded || res.destroyed) return;
    if (!compressed) {
      res.writeHead(200, withSecurityHeaders(req, { ...baseHeaders, ETag: entry.etags.identity }));
      res.end(entry.raw);
      return;
    }
    res.writeHead(200, withSecurityHeaders(req, { ...baseHeaders, 'Content-Encoding': encoding, ETag: etag }));
    res.end(compressed);
  });
}

const indexHtmlPaths = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')];

function computeHtmlEtags(htmlCache, htmlCsp = '') {
  if (!htmlCache) return null;
  const csp = typeof htmlCsp === 'string' ? htmlCsp : '';
  const hashFor = (encoding, buf) => {
    const digest = crypto.createHash('sha256')
      .update(encoding)
      .update('\0')
      .update(csp)
      .update('\0')
      .update(buf)
      .digest('hex')
      .slice(0, 24);
    return `"${digest}-${encoding}"`;
  };
  return {
    br: hashFor('br', htmlCache.br),
    gzip: hashFor('gzip', htmlCache.gzip),
    identity: hashFor('identity', htmlCache.raw)
  };
}

function stripWeakEtagPrefix(tag) {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

function matchesIfNoneMatch(ifNoneMatchHeader, currentEtag) {
  if (!currentEtag || !ifNoneMatchHeader) return false;
  const raw = Array.isArray(ifNoneMatchHeader)
    ? ifNoneMatchHeader.join(',')
    : (typeof ifNoneMatchHeader === 'string' ? ifNoneMatchHeader : '');
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const targetOpaque = stripWeakEtagPrefix(currentEtag.trim());
  let i = 0;
  const len = trimmed.length;
  while (i < len) {
    while (i < len && (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === ',')) i++;
    if (i >= len) break;
    if (trimmed[i] === '*') {
      let j = i + 1;
      while (j < len && (trimmed[j] === ' ' || trimmed[j] === '\t')) j++;
      if (j === len || trimmed[j] === ',') return true;
    }
    const start = i;
    let inQuotes = false;
    while (i < len) {
      const ch = trimmed[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === ',' && !inQuotes) break;
      i++;
    }
    const token = trimmed.slice(start, i).trim();
    if (!token) continue;
    const opaque = stripWeakEtagPrefix(token);
    if (opaque.length >= 2 && opaque[0] === '"' && opaque[opaque.length - 1] === '"' && opaque === targetOpaque) {
      return true;
    }
  }
  return false;
}

function loadStaticHtmlCache(paths = indexHtmlPaths, sb = null) {
  for (const p of paths) {
    try {
      const raw = fs.readFileSync(p);
      const htmlText = raw.toString('utf8');
      const cache = {
        raw,
        gzip: zlib.gzipSync(raw, { level: 9 }),
        br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }),
        scriptHashes: computeInlineBlockHashes(htmlText, 'script'),
        styleHashes: computeInlineBlockHashes(htmlText, 'style')
      };
      cache.csp = buildHtmlCsp(cache, sb);
      cache.etags = computeHtmlEtags(cache, cache.csp);
      return cache;
    } catch {}
  }
  return null;
}

function loadStaticAsset(relPath, contentType, cacheControl, extraHeaders) {
  try {
    const raw = fs.readFileSync(path.join(__dirname, relPath));
    const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
    return { raw, contentType, cacheControl, etag, extraHeaders: extraHeaders || null };
  } catch {
    return null;
  }
}

function parseAllowedOrigins(raw) {
  const allowed = new Set();
  if (typeof raw !== 'string' || !raw.trim()) return allowed;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username && !parsed.password &&
        parsed.pathname === '/' && !parsed.search && !parsed.hash
      ) {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {}
  }
  return allowed;
}

function isWebSocketOriginAllowed(req, allowedOrigins) {
  const headers = req && req.headers ? req.headers : {};
  const origin = headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string') return false;

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.username || parsedOrigin.password ||
    parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash
  ) {
    return false;
  }

  if (allowedOrigins && allowedOrigins.has(parsedOrigin.origin.toLowerCase())) {
    return true;
  }

  const hostHeader = headers.host;
  if (typeof hostHeader !== 'string') return false;
  const trimmedHost = hostHeader.trim();
  if (!trimmedHost || /[\s/\\@?#]/.test(trimmedHost)) return false;

  let expectedHostUrl;
  try {
    expectedHostUrl = new URL(`${parsedOrigin.protocol}//${trimmedHost}`);
  } catch {
    return false;
  }
  if (
    expectedHostUrl.username || expectedHostUrl.password ||
    expectedHostUrl.pathname !== '/' || expectedHostUrl.search || expectedHostUrl.hash
  ) {
    return false;
  }

  return parsedOrigin.host.toLowerCase() === expectedHostUrl.host.toLowerCase();
}

function normalizeClientIp(rawIp) {
  if (typeof rawIp !== 'string') return 'unknown';
  let ip = rawIp.trim().toLowerCase();
  if (!ip) return 'unknown';
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip || 'unknown';
}

function normalizeTrustProxyHops(trustProxy) {
  if (trustProxy === true) return 1;
  if (Number.isInteger(trustProxy) && trustProxy > 0) return trustProxy;
  return 0;
}

function getClientIp(req, trustProxy = false) {
  const hops = normalizeTrustProxyHops(trustProxy);
  if (hops > 0 && req && req.headers) {
    const rawHeader = req.headers['x-forwarded-for'];
    const headerStr = Array.isArray(rawHeader)
      ? rawHeader.join(',')
      : (typeof rawHeader === 'string' ? rawHeader : '');
    if (headerStr) {
      const parts = headerStr
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length >= hops) {
        return normalizeClientIp(parts[parts.length - hops]);
      }
    }
  }
  const remote = req && req.socket ? req.socket.remoteAddress : '';
  return normalizeClientIp(remote);
}

function createAppServer(customHtmlPaths, customEnv, customOptions) {
  const env = customEnv || process.env;
  const opts = customOptions && typeof customOptions === 'object' ? customOptions : {};
  const wsMaxConnections = Number.isInteger(opts.wsMaxConnections) && opts.wsMaxConnections > 0
    ? opts.wsMaxConnections
    : WS_MAX_CONNECTIONS;
  const wsMaxConnectionsPerIp = Number.isInteger(opts.wsMaxConnectionsPerIp) && opts.wsMaxConnectionsPerIp > 0
    ? opts.wsMaxConnectionsPerIp
    : WS_MAX_CONNECTIONS_PER_IP;
  const wsUnjoinedTimeoutMs = Number.isFinite(opts.wsUnjoinedTimeoutMs) && opts.wsUnjoinedTimeoutMs > 0
    ? opts.wsUnjoinedTimeoutMs
    : WS_UNJOINED_TIMEOUT_MS;
  const envBackpressureBytes = env.WS_STATE_BACKPRESSURE_BYTES !== undefined ? Number(env.WS_STATE_BACKPRESSURE_BYTES) : NaN;
  const wsStateBackpressureBytes = Number.isFinite(opts.wsStateBackpressureBytes) && opts.wsStateBackpressureBytes >= 0
    ? opts.wsStateBackpressureBytes
    : (Number.isFinite(envBackpressureBytes) && envBackpressureBytes >= 0 ? envBackpressureBytes : WS_STATE_BACKPRESSURE_BYTES);
  const trustProxy = normalizeTrustProxyHops(opts.trustProxy);
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const connectionsByIp = new Map();
  let closed = false;
  let gameTimer = null;
  let gameLoopActive = false;
  let nextTickAt = 0;
  let ticksSinceBroadcast = 0;
  let pingTimer = null;
  const MAX_CATCHUP_TICKS = 4;

  function scheduleNextGameTick() {
    if (closed || !gameLoopActive) return;
    const delay = Math.max(1, Math.ceil(nextTickAt - performance.now()));
    gameTimer = setTimeout(runGameTick, delay);
    gameTimer.unref();
  }

  function runGameTick() {
    gameTimer = null;
    if (closed || !gameLoopActive) return;
    let steps = 0;
    while (performance.now() >= nextTickAt && steps < MAX_CATCHUP_TICKS) {
      engine.stepPhysics();
      if (closed || !gameLoopActive) return;
      ticksSinceBroadcast++;
      nextTickAt += TICK_MS;
      steps++;
      if (ticksSinceBroadcast >= TICKS_PER_BROADCAST) {
        ticksSinceBroadcast = 0;
        const ph = engine.getPhase();
        if (ph === 'countdown' || ph === 'race') engine.broadcastState();
      }
    }
    if (steps === MAX_CATCHUP_TICKS && performance.now() >= nextTickAt) {
      nextTickAt = performance.now() + TICK_MS;
    }
    scheduleNextGameTick();
  }

  function startGameTimers() {
    if (closed || gameLoopActive) return;
    gameLoopActive = true;
    ticksSinceBroadcast = 0;
    nextTickAt = performance.now() + TICK_MS;
    scheduleNextGameTick();
  }

  function stopGameTimers() {
    gameLoopActive = false;
    ticksSinceBroadcast = 0;
    nextTickAt = 0;
    if (gameTimer) { clearTimeout(gameTimer); gameTimer = null; }
  }

  function syncGameTimers(phase) {
    if (phase === 'countdown' || phase === 'race') {
      startGameTimers();
    } else {
      stopGameTimers();
    }
  }

  const engine = createGameEngine({ onPhaseChange: syncGameTimers, wsUnjoinedTimeoutMs, wsStateBackpressureBytes });
  const sb = createSupabaseClient(env, { fetchTimeoutMs: opts.fetchTimeoutMs });
  const publicTracksCacheTtlMs = Number.isFinite(opts.publicTracksCacheTtlMs) && opts.publicTracksCacheTtlMs >= 0
    ? opts.publicTracksCacheTtlMs
    : DEFAULT_PUBLIC_TRACKS_CACHE_TTL_MS;
  let publicTracksCache = null;
  let publicTracksInflight = null;
  let publicTracksCacheVersion = 0;

  function invalidatePublicTracksCache() {
    publicTracksCacheVersion++;
    publicTracksCache = null;
    publicTracksInflight = null;
  }

  async function getPublicTracksCached(trackMetaSelect) {
    const now = Date.now();
    if (publicTracksCacheTtlMs > 0 && publicTracksCache && now < publicTracksCache.expiresAt) {
      return publicTracksCache;
    }
    if (publicTracksInflight) {
      return publicTracksInflight;
    }
    const version = publicTracksCacheVersion;
    const publicTracksQuery = `tracks?is_public=eq.true&select=${trackMetaSelect}&order=created_at.desc&limit=50`;
    const promise = (async () => {
      try {
        const rows = await sb.rest(publicTracksQuery, { token: undefined });
        const list = attachTrackPreviews(Array.isArray(rows) ? rows : []);
        const entry = createPublicTracksCacheEntry(list);
        if (publicTracksCacheTtlMs > 0 && publicTracksCacheVersion === version) {
          entry.expiresAt = Date.now() + publicTracksCacheTtlMs;
          publicTracksCache = entry;
        }
        return entry;
      } finally {
        if (publicTracksInflight === promise) {
          publicTracksInflight = null;
        }
      }
    })();
    publicTracksInflight = promise;
    return promise;
  }
  const publicTrackDetailCacheTtlMs = Number.isFinite(opts.publicTrackDetailCacheTtlMs) && opts.publicTrackDetailCacheTtlMs >= 0
    ? opts.publicTrackDetailCacheTtlMs
    : DEFAULT_PUBLIC_TRACK_DETAIL_CACHE_TTL_MS;
  const publicTrackDetailCacheMaxEntries = Number.isInteger(opts.publicTrackDetailCacheMaxEntries) && opts.publicTrackDetailCacheMaxEntries >= 0
    ? opts.publicTrackDetailCacheMaxEntries
    : DEFAULT_PUBLIC_TRACK_DETAIL_CACHE_MAX_ENTRIES;
  const isPublicTrackDetailCacheEnabled = publicTrackDetailCacheTtlMs > 0 && publicTrackDetailCacheMaxEntries > 0;
  const publicTrackDetailCache = new Map();
  const publicTrackDetailInflight = new Map();
  const publicTrackDetailActiveFills = new Map();

  function beginPublicTrackDetailFill(cacheKey) {
    const fillToken = {};
    let fills = publicTrackDetailActiveFills.get(cacheKey);
    if (!fills) {
      fills = new Set();
      publicTrackDetailActiveFills.set(cacheKey, fills);
    }
    fills.add(fillToken);
    return fillToken;
  }

  function finishPublicTrackDetailFill(cacheKey, fillToken) {
    const fills = publicTrackDetailActiveFills.get(cacheKey);
    if (!fills) return;
    fills.delete(fillToken);
    if (fills.size === 0) {
      publicTrackDetailActiveFills.delete(cacheKey);
    }
  }

  function isPublicTrackDetailFillValid(cacheKey, fillToken) {
    const fills = publicTrackDetailActiveFills.get(cacheKey);
    return Boolean(fills && fills.has(fillToken));
  }

  function getCachedPublicTrackDetail(cacheKey) {
    if (!isPublicTrackDetailCacheEnabled) return null;
    const entry = publicTrackDetailCache.get(cacheKey);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      publicTrackDetailCache.delete(cacheKey);
      return null;
    }
    publicTrackDetailCache.delete(cacheKey);
    publicTrackDetailCache.set(cacheKey, entry);
    return entry;
  }

  function setCachedPublicTrackDetail(cacheKey, entry, fillToken) {
    if (!isPublicTrackDetailCacheEnabled || !isPublicTrackDetailFillValid(cacheKey, fillToken)) return;
    entry.expiresAt = Date.now() + publicTrackDetailCacheTtlMs;
    publicTrackDetailCache.delete(cacheKey);
    publicTrackDetailCache.set(cacheKey, entry);
    while (publicTrackDetailCache.size > publicTrackDetailCacheMaxEntries) {
      const oldestKey = publicTrackDetailCache.keys().next().value;
      publicTrackDetailCache.delete(oldestKey);
    }
  }

  function invalidatePublicTrackDetailCache(id) {
    const cacheKey = typeof id === 'string' ? id.toLowerCase() : '';
    if (cacheKey) {
      publicTrackDetailCache.delete(cacheKey);
      publicTrackDetailInflight.delete(cacheKey);
      publicTrackDetailActiveFills.delete(cacheKey);
    } else {
      publicTrackDetailCache.clear();
      publicTrackDetailInflight.clear();
      publicTrackDetailActiveFills.clear();
    }
  }

  async function fetchPublicTrackDetailCoalesced(id, cacheKey, trackFullSelect) {
    const existing = publicTrackDetailInflight.get(cacheKey);
    if (existing) return existing;
    const fillToken = beginPublicTrackDetailFill(cacheKey);
    const promise = (async () => {
      try {
        const rows = await sb.rest(`tracks?id=eq.${encodeURIComponent(id)}&is_public=eq.true&select=${trackFullSelect}&limit=1`, { token: undefined });
        const track = Array.isArray(rows) ? rows[0] : rows;
        if (!track || track.is_public !== true) return null;
        if (Array.isArray(track.points)) setCachedTrackPreview(track.id, track.points);
        const entry = createPublicTrackDetailCacheEntry(track);
        setCachedPublicTrackDetail(cacheKey, entry, fillToken);
        return entry;
      } finally {
        finishPublicTrackDetailFill(cacheKey, fillToken);
        if (publicTrackDetailInflight.get(cacheKey) === promise) {
          publicTrackDetailInflight.delete(cacheKey);
        }
      }
    })();
    publicTrackDetailInflight.set(cacheKey, promise);
    return promise;
  }
  const trackPreviewCache = new Map();
  const TRACK_PREVIEW_CACHE_MAX = 256;
  function getCachedTrackPreview(id) {
    const key = typeof id === 'string' ? id.toLowerCase() : '';
    if (!key) return '';
    const val = trackPreviewCache.get(key);
    if (!val) return '';
    trackPreviewCache.delete(key);
    trackPreviewCache.set(key, val);
    return val;
  }
  function setCachedTrackPreview(id, pathOrPoints) {
    const key = typeof id === 'string' ? id.toLowerCase() : '';
    if (!key) return '';
    const previewPath = typeof pathOrPoints === 'string'
      ? pathOrPoints
      : buildTrackPreviewPath(pathOrPoints);
    if (!previewPath) return '';
    trackPreviewCache.delete(key);
    trackPreviewCache.set(key, previewPath);
    while (trackPreviewCache.size > TRACK_PREVIEW_CACHE_MAX) {
      const oldest = trackPreviewCache.keys().next().value;
      trackPreviewCache.delete(oldest);
    }
    return previewPath;
  }
  function deleteCachedTrackPreview(id) {
    const key = typeof id === 'string' ? id.toLowerCase() : '';
    if (key) trackPreviewCache.delete(key);
  }
  function attachTrackPreview(track) {
    if (!track || typeof track !== 'object') return track;
    if (typeof track.preview_path === 'string' && track.preview_path) return track;
    const cached = getCachedTrackPreview(track.id);
    return cached ? { ...track, preview_path: cached } : track;
  }
  function attachTrackPreviews(list) {
    if (!Array.isArray(list)) return [];
    return list.map(attachTrackPreview);
  }

  let htmlCache = loadStaticHtmlCache(customHtmlPaths || indexHtmlPaths, sb);
  const staticAssets = {
    '/hero.webp': loadStaticAsset('public/hero.webp', 'image/webp', 'public, max-age=31536000, immutable'),
    '/manifest.json': loadStaticAsset('public/manifest.json', 'application/manifest+json; charset=utf-8', 'public, max-age=3600'),
    '/icon.svg': loadStaticAsset('public/icon.svg', 'image/svg+xml', 'public, max-age=31536000, immutable', { 'Content-Security-Policy': SVG_CSP_HEADER_VALUE })
  };
  const IMMUTABLE_WEBP = 'public, max-age=31536000, immutable';
  for (const id of VALID_CAR_MODELS) {
    staticAssets[`/assets/cars/${id}.webp`] = loadStaticAsset(`public/assets/cars/${id}.webp`, 'image/webp', IMMUTABLE_WEBP);
  }
  for (const tex of ['grass', 'asphalt', 'sand', 'gravel', 'water', 'plaza']) {
    staticAssets[`/assets/textures/${tex}.webp`] = loadStaticAsset(`public/assets/textures/${tex}.webp`, 'image/webp', IMMUTABLE_WEBP);
  }
  for (const prop of ['tree1', 'tree2', 'palm', 'yacht', 'building']) {
    staticAssets[`/assets/props/${prop}.webp`] = loadStaticAsset(`public/assets/props/${prop}.webp`, 'image/webp', IMMUTABLE_WEBP);
  }

  const BASE_H = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  const BR_H = { ...BASE_H, 'Content-Encoding': 'br' }, GZ_H = { ...BASE_H, 'Content-Encoding': 'gzip' };
  const CONFIG_CACHE_CONTROL = 'public, max-age=300, must-revalidate';
  const configBody = JSON.stringify({
    authEnabled: sb.enabled,
    supabaseUrl: sb.enabled ? sb.url : '',
    supabaseAnonKey: sb.enabled ? sb.anonKey : '',
    carModels: CAR_MODELS,
    biomes: VALID_BIOMES
  });
  const configEtag = `"${crypto.createHash('sha256').update(configBody).digest('hex').slice(0, 24)}"`;

  async function handleApi(req, res, urlPath) {
    const method = req.method || 'GET';
    const authHeader = (req.headers && req.headers.authorization) || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (urlPath === '/api/config' && method === 'GET') {
      if (matchesIfNoneMatch(req.headers && req.headers['if-none-match'], configEtag)) {
        res.writeHead(304, withSecurityHeaders(req, {
          ETag: configEtag,
          'Cache-Control': CONFIG_CACHE_CONTROL
        }));
        res.end();
        return;
      }
      res.writeHead(200, withSecurityHeaders(req, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': CONFIG_CACHE_CONTROL,
        ETag: configEtag
      }));
      res.end(configBody);
      return;
    }

    if (urlPath === '/api/lobby-status' && method === 'GET') {
      const st = engine.getState();
      const players = Array.isArray(st.players) ? st.players : [];
      const spectators = Array.isArray(st.spectators) ? st.spectators : [];
      const humanCount = players.filter(p => !p.isBot).length;
      const totalPlayers = players.length;
      const maxPlayers = 8;
      const maxSpectators = Number.isFinite(st.maxSpectators) ? st.maxSpectators : MAX_SPECTATORS;
      const spectatorCount = spectators.length;
      const queuedCount = spectators.filter(s => s && s.queued).length;
      const phase = st.gamePhase;
      const hasTrack = Boolean(st.trackData);
      const canJoin = phase === 'lobby' && humanCount < maxPlayers;
      const canSpectate = phase !== 'lobby' && spectatorCount < maxSpectators;
      const statusKey = `${phase}:${humanCount}:${totalPlayers}:${maxPlayers}:${hasTrack ? 1 : 0}:${canJoin ? 1 : 0}:${spectatorCount}:${queuedCount}:${canSpectate ? 1 : 0}`;
      const etag = `"ls-${crypto.createHash('sha256').update(statusKey).digest('hex').slice(0, 16)}"`;
      if (matchesIfNoneMatch(req.headers && req.headers['if-none-match'], etag)) {
        res.writeHead(304, withSecurityHeaders(req, {
          ETag: etag,
          'Cache-Control': 'no-cache'
        }));
        res.end();
        return;
      }
      const body = JSON.stringify({
        phase,
        humanCount,
        totalPlayers,
        maxPlayers,
        hasTrack,
        canJoin,
        spectatorCount,
        queuedCount,
        canSpectate
      });
      res.writeHead(200, withSecurityHeaders(req, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        ETag: etag
      }));
      res.end(body);
      return;
    }

    if (!sb.enabled) {
      return sendJson(req, res, 503, { error: 'Cloudové ukládání tratí není na tomto serveru zapnuté.' });
    }

    try {
      if (urlPath === '/api/profile') {
        const user = await sb.verifyUser(token, { allowRlsPassThrough: method === 'GET' });
        if (!user) return sendJson(req, res, 401, { error: 'Vyžadováno přihlášení.' });
        if (method === 'GET') {
          const rows = await sb.rest(`profiles?id=eq.${encodeURIComponent(user.id)}&select=display_name,car_model,sound_preset`, { token });
          const prof = Array.isArray(rows) && rows[0] ? rows[0] : { display_name: user.name, car_model: 'f1', sound_preset: 'f1' };
          return sendJson(req, res, 200, { id: user.id, email: user.email, ...prof });
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req, 16 * 1024);
          const displayName = Array.from(String(body.display_name || user.name).trim()).slice(0, 20).join('') || 'Hráč';
          const carModel = VALID_CAR_MODELS.includes(body.car_model) ? body.car_model : 'f1';
          const soundPreset = ['f1', 'v8', 'electro'].includes(body.sound_preset) ? body.sound_preset : 'f1';
          await sb.rest('profiles?on_conflict=id', {
            method: 'POST',
            token,
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { id: user.id, display_name: displayName, car_model: carModel, sound_preset: soundPreset, updated_at: new Date().toISOString() }
          });
          return sendJson(req, res, 200, { ok: true, display_name: displayName, car_model: carModel, sound_preset: soundPreset });
        }
      }

      const TRACK_META_SELECT = 'id,owner_id,owner_name,name,map_size,biome,length,is_public,created_at';
      const TRACK_FULL_SELECT = `${TRACK_META_SELECT},points`;

      if (urlPath === '/api/tracks' && method === 'GET') {
        const tracksSendOpts = { cacheControl: 'private, no-cache', etag: true };
        if (!token) {
          const entry = await getPublicTracksCached(TRACK_META_SELECT);
          return sendCachedPublicTracks(req, res, entry);
        }
        const jwtSub = decodeJwtSub(token);
        if (jwtSub) {
          const [publicEntry, myTracks] = await Promise.all([
            getPublicTracksCached(TRACK_META_SELECT),
            sb.rest(`tracks?owner_id=eq.${encodeURIComponent(jwtSub)}&select=${TRACK_META_SELECT}&order=created_at.desc&limit=50`, { token })
          ]);
          return sendJson(req, res, 200, { myTracks: attachTrackPreviews(myTracks), publicTracks: attachTrackPreviews(publicEntry.tracks) }, tracksSendOpts);
        }
        const user = await sb.verifyUser(token);
        if (!user) {
          const entry = await getPublicTracksCached(TRACK_META_SELECT);
          return sendCachedPublicTracks(req, res, entry, 'private, no-cache');
        }
        const [publicEntry, myTracks] = await Promise.all([
          getPublicTracksCached(TRACK_META_SELECT),
          sb.rest(`tracks?owner_id=eq.${encodeURIComponent(user.id)}&select=${TRACK_META_SELECT}&order=created_at.desc&limit=50`, { token })
        ]);
        return sendJson(req, res, 200, { myTracks: attachTrackPreviews(myTracks), publicTracks: attachTrackPreviews(publicEntry.tracks) }, tracksSendOpts);
      }

      if (urlPath === '/api/tracks' && method === 'POST') {
        const user = await sb.verifyUser(token);
        if (!user) return sendJson(req, res, 401, { error: 'Pro uložení tratě se přihlas přes Google.' });
        const body = await readJsonBody(req, 256 * 1024);
        const name = Array.from(String(body.name || '').trim()).slice(0, 30).join('');
        if (!name) return sendJson(req, res, 400, { error: 'Zadej název tratě.' });
        const ms = isValidMapSize(body.map_size) ? body.map_size : 'standard';
        const biome = VALID_BIOMES.includes(body.biome) ? body.biome : 'europe';
        const validated = buildAndValidateTrackForWorld(body.points, MAP_SIZES[ms].w, MAP_SIZES[ms].h);
        if (!validated.ok) return sendJson(req, res, 400, { error: validated.errors.join(' ') });
        const ownerName = Array.from(String(body.owner_name || user.name).trim()).slice(0, 20).join('') || 'Hráč';
        const inserted = await sb.rest(`tracks?select=${TRACK_META_SELECT}`, {
          method: 'POST',
          token,
          prefer: 'return=representation',
          body: {
            owner_id: user.id,
            owner_name: ownerName,
            name,
            map_size: ms,
            biome,
            points: validated.track.center,
            length: validated.track.length,
            is_public: Boolean(body.is_public)
          }
        });
        const createdTrack = Array.isArray(inserted) ? inserted[0] : inserted;
        if (createdTrack && createdTrack.id) {
          setCachedTrackPreview(createdTrack.id, validated.track.center);
        }
        if (Boolean(body.is_public) || (createdTrack && createdTrack.is_public === true)) {
          invalidatePublicTracksCache();
        }
        return sendJson(req, res, 201, { track: attachTrackPreview(createdTrack) });
      }

      const trackPreviewMatch = urlPath.match(/^\/api\/tracks\/([0-9a-f-]{36})\/preview$/i);
      if (trackPreviewMatch && method === 'GET') {
        const id = trackPreviewMatch[1];
        const cacheKey = id.toLowerCase();
        const cachedDetail = getCachedPublicTrackDetail(cacheKey);
        if (cachedDetail) {
          const cachedPrev = getCachedTrackPreview(id);
          if (cachedPrev) {
            return sendJson(req, res, 200, { id, preview_path: cachedPrev }, { cacheControl: 'public, max-age=300', etag: true });
          }
        }
        let track = null;
        if (!token) {
          const entry = await fetchPublicTrackDetailCoalesced(id, cacheKey, TRACK_FULL_SELECT);
          if (!entry) return sendJson(req, res, 404, { error: 'Trať nenalezena.' });
          const parsed = JSON.parse(entry.raw.toString('utf8'));
          track = parsed && parsed.track;
        } else {
          const user = await sb.verifyUser(token, { allowRlsPassThrough: true });
          if (!user) {
            const entry = await fetchPublicTrackDetailCoalesced(id, cacheKey, TRACK_FULL_SELECT);
            if (!entry) return sendJson(req, res, 404, { error: 'Trať nenalezena.' });
            const parsed = JSON.parse(entry.raw.toString('utf8'));
            track = parsed && parsed.track;
          } else {
            const filter = `id=eq.${encodeURIComponent(id)}&or=(is_public.eq.true,owner_id.eq.${encodeURIComponent(user.id)})`;
            const rows = await sb.rest(`tracks?${filter}&select=id,owner_id,is_public,points&limit=1`, { token });
            track = Array.isArray(rows) ? rows[0] : rows;
            if (!track || (!track.is_public && track.owner_id !== user.id)) {
              return sendJson(req, res, 404, { error: 'Trať nenalezena.' });
            }
          }
        }
        const previewPath = setCachedTrackPreview(id, track && track.points);
        if (!previewPath) return sendJson(req, res, 404, { error: 'Náhled tratě není dostupný.' });
        return sendJson(req, res, 200, { id, preview_path: previewPath }, {
          cacheControl: track && track.is_public ? 'public, max-age=300' : 'private, no-store',
          etag: true
        });
      }

      async function fetchAccessibleTrackDetail(id, cacheKey) {
        const cached = getCachedPublicTrackDetail(cacheKey);
        if (cached) {
          return { track: cached.track, entry: cached, isPublic: true };
        }
        if (!token) {
          const entry = await fetchPublicTrackDetailCoalesced(id, cacheKey, TRACK_FULL_SELECT);
          if (!entry) return null;
          return { track: entry.track, entry, isPublic: true };
        }
        const inflightPublic = publicTrackDetailInflight.get(cacheKey);
        if (inflightPublic) {
          const entry = await inflightPublic;
          if (entry) return { track: entry.track, entry, isPublic: true };
        }
        const fillToken = beginPublicTrackDetailFill(cacheKey);
        try {
          const user = await sb.verifyUser(token, { allowRlsPassThrough: true });
          if (!user) {
            const entry = await fetchPublicTrackDetailCoalesced(id, cacheKey, TRACK_FULL_SELECT);
            if (!entry) return null;
            return { track: entry.track, entry, isPublic: true };
          }
          const filter = `id=eq.${encodeURIComponent(id)}&or=(is_public.eq.true,owner_id.eq.${encodeURIComponent(user.id)})`;
          const rows = await sb.rest(`tracks?${filter}&select=${TRACK_FULL_SELECT}&limit=1`, { token });
          const track = Array.isArray(rows) ? rows[0] : rows;
          if (!track || (!track.is_public && track.owner_id !== user.id)) {
            return null;
          }
          if (track.is_public === true) {
            const entry = createPublicTrackDetailCacheEntry(track);
            setCachedPublicTrackDetail(cacheKey, entry, fillToken);
            return { track, entry, isPublic: true };
          }
          return { track, entry: null, isPublic: false };
        } finally {
          finishPublicTrackDetailFill(cacheKey, fillToken);
        }
      }

      const trackLoadMatch = urlPath.match(/^\/api\/tracks\/([0-9a-f-]{36})\/load$/i);
      if (trackLoadMatch && method === 'POST') {
        const id = trackLoadMatch[1];
        const cacheKey = id.toLowerCase();
        const body = await readJsonBody(req, 4 * 1024);
        const sessionToken = typeof body.sessionToken === 'string' ? body.sessionToken.trim() : '';
        const preCheck = engine.canLoadCloudTrack(sessionToken);
        if (!preCheck.ok) {
          return sendJson(req, res, preCheck.status, { error: preCheck.error });
        }
        const resolved = await fetchAccessibleTrackDetail(id, cacheKey);
        if (!resolved || !resolved.track) {
          return sendJson(req, res, 404, { error: 'Trať nenalezena.' });
        }
        const track = resolved.track;
        if (Array.isArray(track.points)) setCachedTrackPreview(track.id, track.points);
        const loaded = engine.loadCloudTrack({
          sessionToken,
          points: track.points,
          mapSize: track.map_size,
          biome: track.biome,
          trackMeta: {
            id: track.id,
            name: track.name,
            ownerName: track.owner_name
          }
        });
        if (!loaded.ok) {
          return sendJson(req, res, loaded.status, { error: loaded.error });
        }
        return sendJson(req, res, 200, {
          ok: true,
          track: {
            id: track.id,
            name: track.name,
            map_size: loaded.mapSize,
            biome: loaded.biome,
            length: loaded.length
          }
        }, { cacheControl: 'no-store' });
      }

      const trackIdMatch = urlPath.match(/^\/api\/tracks\/([0-9a-f-]{36})$/i);
      if (trackIdMatch) {
        const id = trackIdMatch[1];
        const cacheKey = id.toLowerCase();
        if (method === 'GET') {
          const resolved = await fetchAccessibleTrackDetail(id, cacheKey);
          if (!resolved) {
            return sendJson(req, res, 404, { error: 'Trať nenalezena.' });
          }
          if (resolved.track && Array.isArray(resolved.track.points)) {
            setCachedTrackPreview(resolved.track.id, resolved.track.points);
          }
          if (resolved.entry) {
            return sendCachedPublicTrackDetail(req, res, resolved.entry);
          }
          return sendJson(req, res, 200, { track: resolved.track }, { cacheControl: 'no-store', etag: true });
        }
        const user = await sb.verifyUser(token);
        if (!user) return sendJson(req, res, 401, { error: 'Vyžadováno přihlášení.' });
        if (method === 'PATCH') {
          const body = await readJsonBody(req, 256 * 1024);
          const patch = {};
          if (typeof body.is_public === 'boolean') patch.is_public = body.is_public;
          if (typeof body.name === 'string' && body.name.trim()) patch.name = Array.from(body.name.trim()).slice(0, 30).join('');
          if (body.biome !== undefined) {
            if (!VALID_BIOMES.includes(body.biome)) return sendJson(req, res, 400, { error: 'Neplatný biom tratě.' });
            patch.biome = body.biome;
          }
          if (body.map_size !== undefined) {
            if (!isValidMapSize(body.map_size)) return sendJson(req, res, 400, { error: 'Neplatná velikost mapy.' });
            patch.map_size = body.map_size;
          }
          if (body.points !== undefined) {
            const ms = patch.map_size || 'standard';
            const validated = buildAndValidateTrackForWorld(body.points, MAP_SIZES[ms].w, MAP_SIZES[ms].h);
            if (!validated.ok) return sendJson(req, res, 400, { error: validated.errors.join(' ') });
            patch.points = validated.track.center;
            patch.length = validated.track.length;
          }
          if (Object.keys(patch).length === 0) return sendJson(req, res, 400, { error: 'Žádné pole ke změně.' });
          const updated = await sb.rest(`tracks?id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(user.id)}&select=${TRACK_META_SELECT}`, {
            method: 'PATCH', token, prefer: 'return=representation', body: patch
          });
          const updatedTrack = Array.isArray(updated) ? updated[0] : updated;
          if (updatedTrack && patch.points) setCachedTrackPreview(id, patch.points);
          if (updatedTrack && (typeof patch.is_public === 'boolean' || updatedTrack.is_public === true)) {
            invalidatePublicTracksCache();
            invalidatePublicTrackDetailCache(id);
          }
          return sendJson(req, res, 200, { track: updatedTrack ? attachTrackPreview(updatedTrack) : undefined });
        }
        if (method === 'DELETE') {
          const deleted = await sb.rest(`tracks?id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(user.id)}&select=is_public`, {
            method: 'DELETE', token, prefer: 'return=representation'
          });
          deleteCachedTrackPreview(id);
          if (!Array.isArray(deleted) || deleted.some((row) => !row || row.is_public !== false)) {
            invalidatePublicTracksCache();
            invalidatePublicTrackDetailCache(id);
          }
          return sendJson(req, res, 200, { ok: true });
        }
      }

      return sendJson(req, res, 404, { error: 'Požadovaná služba nebyla nalezena.' });
    } catch (err) {
      if (res.writableEnded) return;
      if (err && err.expose === true) {
        const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
        return sendJson(req, res, status, { error: err.message || 'Neplatný požadavek.' });
      }
      console.error('API error:', {
        method,
        path: urlPath,
        status: err && err.status,
        upstreamStatus: err && err.upstreamStatus,
        upstreamMethod: err && err.upstreamMethod,
        upstreamPath: err && err.upstreamPath,
        upstreamDetails: err && err.upstreamDetails,
        message: err && err.message
      });
      const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      const safeMessage = status >= 400 && status < 500 ? 'Požadavek se nepodařilo zpracovat.' : 'Chyba serveru.';
      return sendJson(req, res, status, { error: safeMessage });
    }
  }

  const server = http.createServer((req, res) => {
    const u = req.url || '/', q = u.indexOf('?'), urlPath = q === -1 ? u : u.slice(0, q);
    if (urlPath.startsWith('/api/')) {
      Promise.resolve(handleApi(req, res, urlPath)).catch((err) => {
        console.error('Unhandled API error:', {
          method: req && req.method,
          path: urlPath,
          message: err && err.message
        });
        if (!res.writableEnded && !res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(500, withSecurityHeaders(req, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store'
            }));
            res.end(JSON.stringify({ error: 'Chyba serveru.' }));
          } else {
            res.end();
          }
        }
      });
      return;
    }
    const asset = staticAssets[urlPath];
    if (asset) {
      if (req.headers && req.headers['if-none-match'] === asset.etag) {
        res.writeHead(304, withSecurityHeaders(req, { ETag: asset.etag, 'Cache-Control': asset.cacheControl, ...(asset.extraHeaders || {}) }));
        res.end();
        return;
      }
      res.writeHead(200, withSecurityHeaders(req, { 'Content-Type': asset.contentType, 'Cache-Control': asset.cacheControl, ETag: asset.etag, ...(asset.extraHeaders || {}) }));
      res.end(asset.raw);
      return;
    }
    if (urlPath === '/' || urlPath === '/index.html') {
      if (!htmlCache) {
        htmlCache = loadStaticHtmlCache(customHtmlPaths || indexHtmlPaths, sb);
      }
      if (!htmlCache) { res.writeHead(500, withSecurityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' })); res.end('Chybi index.html'); return; }
      const ae = (req.headers && req.headers['accept-encoding']) || '';
      let baseHeaders;
      let body;
      let etag;
      if (ae.includes('br')) {
        baseHeaders = BR_H;
        body = htmlCache.br;
        etag = htmlCache.etags.br;
      } else if (ae.includes('gzip')) {
        baseHeaders = GZ_H;
        body = htmlCache.gzip;
        etag = htmlCache.etags.gzip;
      } else {
        baseHeaders = BASE_H;
        body = htmlCache.raw;
        etag = htmlCache.etags.identity;
      }
      if (matchesIfNoneMatch(req.headers && req.headers['if-none-match'], etag)) {
        res.writeHead(304, withSecurityHeaders(req, {
          'Cache-Control': BASE_H['Cache-Control'],
          Vary: BASE_H.Vary,
          ETag: etag,
          'Content-Security-Policy': htmlCache.csp
        }));
        res.end();
        return;
      }
      res.writeHead(200, withSecurityHeaders(req, {
        ...baseHeaders,
        ETag: etag,
        'Content-Security-Policy': htmlCache.csp
      }));
      res.end(body);
    } else {
      res.writeHead(404, withSecurityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('404 Nenalezeno');
    }
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: WS_MAX_PAYLOAD,
    verifyClient: (info, done) => {
      if (isWebSocketOriginAllowed(info.req, allowedOrigins)) {
        done(true);
      } else {
        done(false, 403, 'Forbidden');
      }
    }
  });

  function startPingTimer() {
    if (closed || pingTimer) return;
    pingTimer = setInterval(() => {
      wss.clients.forEach((ws) => {
        if (ws.isAlive === false) { ws.terminate(); return; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      });
    }, WS_PING_INTERVAL_MS);
    pingTimer.unref();
  }

  function stopPingTimer() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  }
  wss.on('connection', (ws, req) => {
    ws.on('error', () => {});
    const clientIp = getClientIp(req, trustProxy);
    let ipCounted = false;
    const releaseIpSlot = () => {
      if (!ipCounted) return;
      ipCounted = false;
      const next = (connectionsByIp.get(clientIp) || 0) - 1;
      if (next <= 0) connectionsByIp.delete(clientIp);
      else connectionsByIp.set(clientIp, next);
    };
    ws.on('close', () => {
      releaseIpSlot();
      if (wss.clients.size === 0) stopPingTimer();
    });
    if (wss.clients.size > wsMaxConnections) {
      ws.close(1013, 'Server connection limit reached');
      return;
    }
    const currentIpCount = connectionsByIp.get(clientIp) || 0;
    if (currentIpCount >= wsMaxConnectionsPerIp) {
      ws.close(1013, 'Too many connections from this IP');
      return;
    }
    connectionsByIp.set(clientIp, currentIpCount + 1);
    ipCounted = true;
    startPingTimer();
    engine.handleConnection(ws);
  });

  return {
    server, wss, engine,
    close: () => new Promise((resolve) => {
      closed = true;
      stopGameTimers();
      stopPingTimer();
      connectionsByIp.clear();
      publicTracksCache = null;
      publicTracksInflight = null;
      publicTrackDetailCache.clear();
      publicTrackDetailInflight.clear();
      publicTrackDetailActiveFills.clear();
      engine.clearQualTimer(); engine.clearFinishBeatTimer(); engine.clearAllReconnectTimers(); engine.clearAllUnjoinedTimers();
      wss.close(() => server.close(() => resolve()));
    })
  };
}

if (require.main === module) {
  const { server } = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log('==================================================');
    console.log('F1 Driving v11 server běží! (30 Hz sync, slipstream, 8 modelů, 3 biomy, Supabase)');
    console.log(`Server naslouchá na http://localhost:${PORT}`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const iface of list || []) {
        if (iface.family === 'IPv4' && !iface.internal) console.log(`  http://${iface.address}:${PORT}`);
      }
    }
    console.log('==================================================');
  });
}

module.exports = {
  MAP_SIZES, isValidMapSize, TRACK_N, ROAD_HALF, MIN_TRACK_LENGTH, MIN_SELF_DIST, CHECKPOINTS, TOTAL_LAPS,
  TICK_HZ, BROADCAST_HZ, DT, TICK_MS, TICKS_PER_BROADCAST, MAX_SPEED, OFF_SPEED, ACCEL, TURN_RATE, CAR_COLLISION_DIST, COUNTDOWN_DURATION,
  RECONNECT_GRACE_MS, LOBBY_HOST_GRACE_MS, LOBBY_RECONNECT_GRACE_MS, WS_STATE_BACKPRESSURE_BYTES, WS_MAX_PAYLOAD, WS_MAX_CONNECTIONS, WS_MAX_CONNECTIONS_PER_IP, WS_UNJOINED_TIMEOUT_MS, MAX_TRACK_RAW_POINTS,
  WS_RATE_UNJOINED_BURST, WS_RATE_UNJOINED_PER_SEC, WS_RATE_JOINED_BURST, WS_RATE_JOINED_PER_SEC,
  WS_RATE_DRAW_BURST, WS_RATE_DRAW_PER_SEC,
  SLIPSTREAM_MIN_DIST, SLIPSTREAM_MAX_DIST, SLIPSTREAM_LAT_MAX, SLIPSTREAM_ACCEL_BOOST, SLIPSTREAM_SPEED_BOOST,
  CAR_MODELS, VALID_CAR_MODELS, VALID_BIOMES, PLAYER_COLORS, SPEED_SCALES, BOT_DRIVER_NAMES, BOT_DIFFICULTY_PROFILES,
  pickCarModelColor,
  PRESET_CIRCUITS, PRESET_LABELS, DEFAULT_PRESET_KEY, isValidPresetKey, buildPresetTrackPoints, buildTrackPreviewPath, getCachedPresetTrack, clearPresetTrackCache,
  normalizeAngle, circularIndexDist, signedCircularDelta, distPointToSegmentSq, distPointToSegment,
  segmentsIntersect, resampleClosedLoop, buildAndValidateTrackForWorld, compareCars,
  getLateralOffsets, isCarActive, parseAllowedOrigins, isWebSocketOriginAllowed, getClientIp,
  DEFAULT_JSON_MIN_COMPRESS_BYTES, sendJson,
  createGameEngine, createSupabaseClient, createAppServer
};
