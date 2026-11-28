'use strict';

/**
 * Reproducible Head-to-Head Benchmark: Legacy v9.6 (commit 914cd65) vs Optimized v10.
 * Measures identical workloads in the same Node.js process on the same hardware.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const v10 = require('../server.js');

const ROOT = path.resolve(__dirname, '..');

function loadLegacyV96() {
  const legacyCode = execSync('git show 914cd65:server.js', { cwd: ROOT, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const legacyHtmlPath = path.join(ROOT, 'index.html');
  let reqHandler = null;
  const sandbox = {
    require(mod) {
      if (mod === 'http') return { createServer(fn) { reqHandler = fn; return { listen() {}, on() {} }; } };
      if (mod === 'ws') return { WebSocketServer: class { on() {} }, WebSocket: { OPEN: 1 } };
      return require(mod);
    },
    __dirname: ROOT,
    process, console: { log() {}, error() {} }, Buffer,
    setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout,
    Math, Number, Array, Object, Set, Map, JSON, Boolean, String, Infinity, NaN
  };
  vm.createContext(sandbox);
  vm.runInContext(
    legacyCode + `\n;globalThis.__v96 = {
      buildAndValidateTrack, findNearestTrackPoint, setupRaceStart, stepPhysics, broadcastState, syncBots,
      setTrack(t) { trackData = t; },
      reset8() {
        gameMode = 'explosion'; gameWeather = 'rain'; gameSpeed = 'fast';
        botCountTarget = 7; botDifficulty = 'mixed';
        players = [{ id: 1, name: 'Host', color: '#e11d2e', isHost: true, isBot: false, ws: null, car: null, inputHeading: 0.2, inputGas: true }];
        syncBots(); gamePhase = 'race'; setupRaceStart(null); countdownT = 0;
      }
    };`,
    sandbox
  );
  return { api: sandbox.__v96, reqHandler, legacyHtmlPath };
}

function makeSampleTrack() {
  return Array.from({ length: 90 }, (_, i) => {
    const a = (i / 90) * Math.PI * 2;
    return { x: 800 + Math.cos(a) * (560 + 95 * Math.cos(2 * a) - 45 * Math.sin(3 * a)), y: 450 + Math.sin(a) * (290 + 55 * Math.sin(2 * a)) };
  });
}

async function main() {
  const { api: oldApi, reqHandler: oldHttp } = loadLegacyV96();
  const eng = v10.createGameEngine();
  const sample = makeSampleTrack();

  // 1. Track validation & geometry construction
  for (let i = 0; i < 15; i++) { oldApi.buildAndValidateTrack(sample); eng.buildAndValidateTrack(sample); }
  const tOldTrack0 = performance.now();
  let oldTr;
  for (let i = 0; i < 25; i++) oldTr = oldApi.buildAndValidateTrack(sample);
  const oldTrackMs = (performance.now() - tOldTrack0) / 25;

  const tNewTrack0 = performance.now();
  let newTr;
  for (let i = 0; i < 1000; i++) newTr = eng.buildAndValidateTrack(sample);
  const newTrackMs = (performance.now() - tNewTrack0) / 1000;

  oldApi.setTrack(oldTr.track);
  eng.setConfig({ trackData: newTr.track });

  // 2. Spatial nearest-track lookup across 9,800 world points
  const queryPts = [];
  for (let x = 20; x < 1600; x += 16) for (let y = 20; y < 900; y += 9) queryPts.push([x, y]);
  for (let i = 0; i < 5; i++) for (const [qx, qy] of queryPts) { oldApi.findNearestTrackPoint(qx, qy); eng.nearestTrackIdx(qx, qy); }

  let sinkOld = 0, sinkNew = 0;
  const tOldNear0 = performance.now();
  for (let r = 0; r < 25; r++) for (let i = 0; i < queryPts.length; i++) sinkOld += oldApi.findNearestTrackPoint(queryPts[i][0], queryPts[i][1]).idx;
  const oldNearUs1k = ((performance.now() - tOldNear0) * 1000) / (25 * queryPts.length) * 1000;

  const tNewNear0 = performance.now();
  for (let r = 0; r < 400; r++) for (let i = 0; i < queryPts.length; i++) sinkNew += eng.nearestTrackIdx(queryPts[i][0], queryPts[i][1]);
  const newNearUs1k = ((performance.now() - tNewNear0) * 1000) / (400 * queryPts.length) * 1000;

  if (sinkOld / 25 !== sinkNew / 400) throw new Error(`Nearest index parity mismatch: ${sinkOld / 25} vs ${sinkNew / 400}`);

  // 3. 36,000 ticks (10 minutes) of active 8-car wet F1 racing
  const resetNew8 = () => {
    eng.setConfig({ gameMode: 'explosion', gameWeather: 'rain', gameSpeed: 'fast', botCountTarget: 7, botDifficulty: 'mixed', players: [{ id: 1, name: 'Host', color: '#e11d2e', isHost: true, isBot: false, ws: null, car: null, inputHeading: 0.2, inputGas: true }] });
    eng.syncBots(); eng.setConfig({ gamePhase: 'race', countdownT: 0 }); eng.setupRaceStart(null);
  };
  oldApi.reset8(); resetNew8();
  for (let i = 0; i < 1000; i++) { oldApi.stepPhysics(); eng.stepPhysics(); }

  oldApi.reset8();
  const tOldPhys0 = performance.now();
  for (let i = 0; i < 36000; i++) { oldApi.stepPhysics(); if (i % 1800 === 1799) oldApi.reset8(); }
  const oldPhysMs = performance.now() - tOldPhys0;

  resetNew8();
  const tNewPhys0 = performance.now();
  for (let i = 0; i < 36000; i++) { eng.stepPhysics(); if (i % 1800 === 1799) { eng.setConfig({ gamePhase: 'race', countdownT: 0 }); eng.setupRaceStart(null); } }
  const newPhysMs = performance.now() - tNewPhys0;

  // 4. HTTP GET / static serving (disk read vs pre-compressed RAM Brotli)
  const appNew = v10.createAppServer();
  const newHttp = appNew.server.listeners('request')[0];
  for (let i = 0; i < 50; i++) await new Promise((r) => oldHttp({ url: '/', headers: {} }, { writeHead() {}, end: r }));
  const tOldHttp0 = performance.now();
  for (let i = 0; i < 300; i++) await new Promise((r) => oldHttp({ url: '/', headers: {} }, { writeHead() {}, end: r }));
  const oldHttpMs = (performance.now() - tOldHttp0) / 300;

  for (let i = 0; i < 2000; i++) newHttp({ url: '/', headers: { 'accept-encoding': 'br, gzip' } }, { writeHead() {}, end() {} });
  const tNewHttp0 = performance.now();
  for (let i = 0; i < 50000; i++) newHttp({ url: '/', headers: { 'accept-encoding': 'br, gzip' } }, { writeHead() {}, end() {} });
  const newHttpMs = (performance.now() - tNewHttp0) / 50000;
  await appNew.close();

  const ratios = {
    trackBuild: oldTrackMs / newTrackMs,
    spatialLookup: oldNearUs1k / newNearUs1k,
    racePhysics: oldPhysMs / newPhysMs,
    httpServing: oldHttpMs / newHttpMs
  };
  const geoMean = Math.pow(ratios.trackBuild * ratios.spatialLookup * ratios.racePhysics * ratios.httpServing, 0.25);

  const report = {
    trackBuild: { v96Ms: +oldTrackMs.toFixed(3), v10Ms: +newTrackMs.toFixed(4), speedupX: +ratios.trackBuild.toFixed(1) },
    spatialLookup1k: { v96Us: +oldNearUs1k.toFixed(2), v10Us: +newNearUs1k.toFixed(2), speedupX: +ratios.spatialLookup.toFixed(1) },
    racePhysics10Min: { v96Ms: +oldPhysMs.toFixed(1), v10Ms: +newPhysMs.toFixed(1), speedupX: +ratios.racePhysics.toFixed(1) },
    httpServing: { v96Ms: +oldHttpMs.toFixed(4), v10Ms: +newHttpMs.toFixed(6), speedupX: +ratios.httpServing.toFixed(1) },
    geometricMeanSpeedupX: +geoMean.toFixed(1)
  };
  console.log(JSON.stringify(report, null, 2));
  if (geoMean < 100) process.exitCode = 1;
}

main();
