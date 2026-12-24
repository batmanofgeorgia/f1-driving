// Lazy-loaded 3D Track Baker, Track Preview & Skid Marks module
const TAU = Math.PI * 2;
const ROAD_HALF = 58;
const SKID_MAX = 1600;
const KERB_CURV_THRESH = 0.11;
const BIOME_NAMES = { europe: 'Evropa', desert: 'Poušť', monaco: 'Monako' };
function normalizeAngle(a) {
  while (a > Math.PI) a -= TAU;
  while (a < -Math.PI) a += TAU;
  return a;
}

export function initTrackBaker(host) {
  let WORLD_W = host.getWorldW();
  let WORLD_H = host.getWorldH();
  const IMG_ASSETS = host.IMG_ASSETS;
  let bakedWorldCanvas = null, bakedWorldKey = null, bakedWorldDirty = false, turfPatternCanvas = null, asphaltPatternCanvas = null;
  let bakedTrackCurv = null, bakedKerbIndices = null;

  const skidX = new Float32Array(SKID_MAX);
  const skidY = new Float32Array(SKID_MAX);
  const skidOff = new Uint8Array(SKID_MAX);
  let skidHead = 0, skidCount = 0, skidPending = 0;
  let skidLayerCanvas = null, skidLayerCtx = null;
  function ensureSkidLayer() {
    if (!skidLayerCanvas) {
      skidLayerCanvas = document.createElement('canvas');
      skidLayerCanvas.width = WORLD_W;
      skidLayerCanvas.height = WORLD_H;
      skidLayerCtx = skidLayerCanvas.getContext('2d');
      if (skidLayerCtx) skidLayerCtx.clearRect(0, 0, WORLD_W, WORLD_H);
    } else if (skidLayerCanvas.width !== WORLD_W || skidLayerCanvas.height !== WORLD_H) {
      skidLayerCanvas.width = WORLD_W;
      skidLayerCanvas.height = WORLD_H;
      if (skidLayerCtx) skidLayerCtx.clearRect(0, 0, WORLD_W, WORLD_H);
    }
    return skidLayerCtx;
  }
  function clearSkidMarks() {
    skidHead = 0; skidCount = 0; skidPending = 0;
    if (skidLayerCtx && skidLayerCanvas) {
      skidLayerCtx.clearRect(0, 0, skidLayerCanvas.width, skidLayerCanvas.height);
    }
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
  
  function ensureTrackBaked(td, weather, biome, clearSkids = false) {
    if (!td || !td.center || td.center.length < 3) return false;
    const w = weather || 'sunny', b = biome || 'europe';
    const key = `${w}|${b}|${WORLD_W}`;
    if (!bakedWorldCanvas || bakedWorldKey !== key || (clearSkids && bakedWorldDirty)) {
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
      // Subtle mowed racetrack lawn stripes
      ctx.fillStyle = w === 'sunny' ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.02)';
      for (let x = -WORLD_H; x < WORLD_W + WORLD_H; x += 96) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + 48, 0); ctx.lineTo(x + 48 - WORLD_H * 0.35, WORLD_H); ctx.lineTo(x - WORLD_H * 0.35, WORLD_H); ctx.closePath(); ctx.fill();
      }
    }
  
    // Compute local curvature per point for smart curbs, kerb haptics & gravel traps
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
  
    // 2. Photographic gravel traps on outer side of sharp corners
    if (td.left && td.right) {
      const gravPat = ready(tex.gravel) ? ctx.createPattern(tex.gravel, 'repeat') : null;
      ctx.save();
      // Soft dark recessed rim under gravel bed
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      for (let i = 0; i < N; i += 2) {
        if (Math.abs(curv[i]) < 0.16) continue;
        const edge = curv[i] > 0 ? td.right[i] : td.left[i];
        const dx = edge.x - center[i].x, dy = edge.y - center[i].y, dl = Math.hypot(dx, dy) || 1;
        const gx = edge.x + (dx / dl) * 26, gy = edge.y + (dy / dl) * 26;
        ctx.beginPath(); ctx.arc(gx, gy, 29, 0, TAU); ctx.fill();
      }
      ctx.fillStyle = gravPat || (b === 'monaco' ? 'rgba(71,85,105,0.65)' : (b === 'desert' ? 'rgba(217,179,130,0.45)' : 'rgba(194,178,128,0.52)'));
      for (let i = 0; i < N; i += 2) {
        if (Math.abs(curv[i]) < 0.16) continue;
        const edge = curv[i] > 0 ? td.right[i] : td.left[i];
        const dx = edge.x - center[i].x, dy = edge.y - center[i].y, dl = Math.hypot(dx, dy) || 1;
        const gx = edge.x + (dx / dl) * 26, gy = edge.y + (dy / dl) * 26;
        ctx.beginPath(); ctx.arc(gx, gy, 26, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }
  
    const strokeTrack = (ox, oy, style, width, dash) => {
      ctx.beginPath(); ctx.moveTo(center[0].x + ox, center[0].y + oy);
      for (let i = 1; i < N; i++) ctx.lineTo(center[i].x + ox, center[i].y + oy);
      ctx.closePath(); ctx.strokeStyle = style; ctx.lineWidth = width;
      if (dash) ctx.setLineDash(dash); ctx.stroke(); if (dash) ctx.setLineDash([]);
    };
  
    ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    // Outer barrier shadow & runoff shoulder
    strokeTrack(6, 8, 'rgba(0,0,0,0.52)', (ROAD_HALF + 14) * 2);
    strokeTrack(0, 0, b === 'monaco' ? '#475569' : (b === 'desert' ? '#574635' : '#2d3a31'), (ROAD_HALF + 12) * 2);
    // Continuous barrier rail
    strokeTrack(0, 0, b === 'monaco' ? '#cbd5e1' : '#64748b', (ROAD_HALF + 11.5) * 2);
    strokeTrack(0, 0, b === 'desert' ? '#3f3429' : '#1e293b', (ROAD_HALF + 8.5) * 2);
  
    // Curvature-aware curbs only in corners
    const curbA = b === 'monaco' ? '#2563eb' : '#dc2626';
    const curbB = '#f8fafc';
    ctx.lineWidth = 10;
    for (let i = 0; i < N; i++) {
      if (Math.abs(curv[i]) < 0.11) continue;
      const next = (i + 1) % N;
      ctx.strokeStyle = ((i >> 1) & 1) === 0 ? curbA : curbB;
      for (const side of [td.left, td.right]) {
        if (!side) continue;
        ctx.beginPath(); ctx.moveTo(side[i].x, side[i].y); ctx.lineTo(side[next].x, side[next].y); ctx.stroke();
      }
    }
  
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
      for (const edge of [td.left, td.right]) {
        ctx.beginPath(); ctx.moveTo(edge[0].x, edge[0].y);
        for (let i = 1; i < edge.length; i++) ctx.lineTo(edge[i].x, edge[i].y);
        ctx.closePath(); ctx.stroke();
      }
    }
  
    // Starting grid boxes painted on asphalt behind start line
    if (td.left && td.right) {
      const rowBehind = (N - 16) % N;
      const lats = [-42, -14, 14, 42];
      ctx.strokeStyle = 'rgba(248,250,252,0.75)'; ctx.lineWidth = 2;
      for (const rowIdx of [0, rowBehind]) {
        const cPt = center[rowIdx], nPt = center[(rowIdx + 1) % N];
        const ang = Math.atan2(nPt.y - cPt.y, nPt.x - cPt.x);
        const tx = Math.cos(ang), ty = Math.sin(ang);
        for (const lat of lats) {
          const bx = cPt.x - ty * lat - tx * 8, by = cPt.y + tx * lat - ty * 8;
          ctx.save(); ctx.translate(bx, by); ctx.rotate(ang);
          ctx.beginPath(); ctx.moveTo(10, -8); ctx.lineTo(14, -8); ctx.lineTo(14, 8); ctx.lineTo(10, 8); ctx.stroke();
          ctx.restore();
        }
      }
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
        for (let ci = 0; ci < N; ci += 3) {
          if ((center[ci].x - px) ** 2 + (center[ci].y - py) ** 2 < 21500) { nearRoad = true; break; }
        }
        if (nearRoad) continue;
        const rot = ((h >> 12) % 360) * (Math.PI / 180);
        const scale = 0.78 + ((h >> 6) % 42) / 100;
  
        if (b === 'europe') {
          const treeImg = ((h & 3) === 0 ? props.tree2 : props.tree1);
          const sz = 66 * scale;
          // Soft directional ground shadow
          ctx.fillStyle = 'rgba(0,0,0,0.38)';
          ctx.beginPath(); ctx.ellipse(px + 7 * scale, py + 9 * scale, sz * 0.42, sz * 0.36, 0.25, 0, TAU); ctx.fill();
          if (ready(treeImg)) {
            ctx.save(); ctx.translate(px, py); ctx.rotate(rot);
            ctx.drawImage(treeImg, -sz / 2, -sz / 2, sz, sz);
            ctx.restore();
          } else {
            ctx.fillStyle = '#14532d'; ctx.beginPath(); ctx.arc(px, py, 20 * scale, 0, TAU); ctx.fill();
          }
        } else if (b === 'desert') {
          if ((h & 3) === 0 && ready(props.palm)) {
            const sz = 62 * scale;
            ctx.fillStyle = 'rgba(0,0,0,0.34)';
            ctx.beginPath(); ctx.ellipse(px + 8 * scale, py + 10 * scale, sz * 0.38, sz * 0.30, 0.3, 0, TAU); ctx.fill();
            ctx.save(); ctx.translate(px, py); ctx.rotate(rot);
            ctx.drawImage(props.palm, -sz / 2, -sz / 2, sz, sz);
            ctx.restore();
          } else {
            // Stadium floodlight tower & warm pool of light
            const lg = ctx.createRadialGradient(px, py, 4, px, py, 82);
            lg.addColorStop(0, 'rgba(254,243,199,0.34)'); lg.addColorStop(1, 'rgba(254,243,199,0)');
            ctx.fillStyle = lg; ctx.beginPath(); ctx.arc(px, py, 82, 0, TAU); ctx.fill();
            ctx.fillStyle = '#e2e8f0'; ctx.beginPath(); ctx.arc(px, py, 5.5, 0, TAU); ctx.fill();
            ctx.fillStyle = '#fef08a'; ctx.beginPath(); ctx.arc(px, py, 3, 0, TAU); ctx.fill();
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
  
    // Desert night vignette
    if (b === 'desert') {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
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
    if (!bakedWorldCanvas) bakeRealistic3DTrack(td, host.getLobbyState().weather || 'sunny', host.getLobbyState().biome || 'europe');
    ctx.drawImage(bakedWorldCanvas, 0, 0, canvas.width, canvas.height);
    const biomeName = BIOME_NAMES[host.getLobbyState().biome] || 'Evropa';
    const lenPart = Number.isFinite(td.length) ? `, délka ${Math.round(td.length)} m` : '';
    const readyLabel = `Náhled závodní tratě: připravena, biom ${biomeName}${lenPart}`;
    canvas.setAttribute('aria-label', readyLabel);
    canvas.textContent = readyLabel;
  }

  function paintSkidMark(car) {
    if (!car || car.exploded || car.eliminated || car.finished) return;
    const sliding = (Math.abs(car.steer || 0) > 0.38 && car.speedKmh > 75) || (car.off && car.speedKmh > 40);
    if (!sliding) return;
    const cH = Math.cos(car.heading), sH = Math.sin(car.heading);
    const bx = car.x - cH * 12, by = car.y - sH * 12;
    const off = car.off ? 1 : 0;
    const dx = sH * 8.5, dy = cH * 8.5;
    skidX[skidHead] = bx + dx; skidY[skidHead] = by - dy; skidOff[skidHead] = off;
    skidHead = (skidHead + 1) % SKID_MAX;
    if (skidCount < SKID_MAX) skidCount++;
    skidX[skidHead] = bx - dx; skidY[skidHead] = by + dy; skidOff[skidHead] = off;
    skidHead = (skidHead + 1) % SKID_MAX;
    if (skidCount < SKID_MAX) skidCount++;
    skidPending = Math.min(SKID_MAX, skidPending + 2);
  }
  
  function renderSkidMarks(ctx, camC, hw, hh) {
    if (skidCount === 0) return;
    const sCtx = ensureSkidLayer();
    if (!sCtx) return;
  
    if (skidPending > 0) {
      const count = Math.min(skidPending, skidCount);
      const start = (skidHead - count + SKID_MAX) % SKID_MAX;
      let hasOn = false;
      sCtx.beginPath();
      for (let k = 0; k < count; k++) {
        const idx = (start + k) % SKID_MAX;
        if (skidOff[idx] !== 0) continue;
        const x = skidX[idx], y = skidY[idx];
        sCtx.moveTo(x + 2.3, y);
        sCtx.arc(x, y, 2.3, 0, TAU);
        hasOn = true;
      }
      if (hasOn) {
        sCtx.fillStyle = 'rgba(9, 13, 22, 0.22)';
        sCtx.fill();
      }
  
      let hasOff = false;
      sCtx.beginPath();
      for (let k = 0; k < count; k++) {
        const idx = (start + k) % SKID_MAX;
        if (skidOff[idx] === 0) continue;
        const x = skidX[idx], y = skidY[idx];
        sCtx.moveTo(x + 2.3, y);
        sCtx.arc(x, y, 2.3, 0, TAU);
        hasOff = true;
      }
      if (hasOff) {
        sCtx.fillStyle = 'rgba(60, 42, 22, 0.24)';
        sCtx.fill();
      }
      skidPending = 0;
    }
  
    if (!camC) {
      ctx.drawImage(skidLayerCanvas, 0, 0);
      return;
    }
    const sx = Math.max(0, Math.floor(camC.x - hw));
    const sy = Math.max(0, Math.floor(camC.y - hh));
    const ex = Math.min(WORLD_W, Math.ceil(camC.x + hw));
    const ey = Math.min(WORLD_H, Math.ceil(camC.y + hh));
    const sw = ex - sx;
    const sh = ey - sy;
    if (sw > 0 && sh > 0) {
      ctx.drawImage(skidLayerCanvas, sx, sy, sw, sh, sx, sy, sw, sh);
    }
  }

  return {
    ensureSkidLayer,
    clearSkidMarks,
    paintSkidMark,
    renderSkidMarks,
    getTurfPatternTile,
    getAsphaltPatternTile,
    ensureTrackBaked,
    bakeRealistic3DTrack,
    drawTrackPreview,
    getBakedWorldCanvas: () => bakedWorldCanvas,
    invalidateBakedWorld: () => { bakedWorldKey = null; },
    resetBakedWorld: () => { bakedWorldCanvas = null; bakedWorldKey = null; bakedWorldDirty = false; bakedTrackCurv = null; bakedKerbIndices = null; },
    getBakedTrackCurv: () => bakedTrackCurv,
    getBakedKerbIndices: () => bakedKerbIndices,
    setWorldSize: (w, h) => { WORLD_W = w; WORLD_H = h; }
  };
}
