      // Pure-JS QR Code SVG generator (Byte mode, Version 1–4, Level L, zero external dependency)
      export function buildQrSvg(text) {
        const bytes = Array.from(new TextEncoder().encode(text));
        const CAPS = [0, 17, 32, 53, 78, 106, 134];
        let ver = 1;
        while (ver < CAPS.length - 1 && bytes.length > CAPS[ver]) ver++;
        const size = ver * 4 + 17;
        const EC_PER_BLOCK = [0, 7, 10, 15, 20, 26, 18];
        const BLOCKS = [0, 1, 1, 1, 1, 1, 2];
        const TOTAL_CW = [0, 26, 44, 70, 100, 134, 172];
        const ecLen = EC_PER_BLOCK[ver], nBlocks = BLOCKS[ver], dataCwTotal = TOTAL_CW[ver] - ecLen * nBlocks;

        const bits = [];
        const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
        pushBits(4, 4); pushBits(bytes.length, 8);
        for (const b of bytes) pushBits(b, 8);
        pushBits(0, Math.min(4, dataCwTotal * 8 - bits.length));
        while (bits.length % 8) bits.push(0);
        const dataCw = [];
        for (let i = 0; i < bits.length; i += 8) {
          let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
          dataCw.push(v);
        }
        let pad = 0;
        while (dataCw.length < dataCwTotal) dataCw.push((pad++ & 1) ? 0x11 : 0xec);

        const gfMul = (a, b) => { let r = 0; for (let i = 0; i < 8; i++) { if (b & 1) r ^= a; const hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1d; b >>= 1; } return r; };
        const polyMul = (p, q) => { const r = new Array(p.length + q.length - 1).fill(0); for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) r[i + j] ^= gfMul(p[i], q[j]); return r; };
        let gen = [1], root = 1;
        for (let i = 0; i < ecLen; i++) { gen = polyMul(gen, [1, root]); root = gfMul(root, 2); }
        const rsEc = (block) => {
          const res = block.concat(new Array(ecLen).fill(0));
          for (let i = 0; i < block.length; i++) {
            const c = res[i];
            if (c) for (let j = 1; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], c);
          }
          return res.slice(block.length);
        };
        const blkSize = Math.floor(dataCwTotal / nBlocks);
        const dataBlocks = [], ecBlocks = [];
        for (let b = 0; b < nBlocks; b++) {
          const sl = dataCw.slice(b * blkSize, (b + 1) * blkSize);
          dataBlocks.push(sl); ecBlocks.push(rsEc(sl));
        }
        const finalCw = [];
        for (let i = 0; i < blkSize; i++) for (let b = 0; b < nBlocks; b++) finalCw.push(dataBlocks[b][i]);
        for (let i = 0; i < ecLen; i++) for (let b = 0; b < nBlocks; b++) finalCw.push(ecBlocks[b][i]);

        const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
        const resv = Array.from({ length: size }, () => new Uint8Array(size));
        const setMod = (r, c, v, isRes = true) => { if (r >= 0 && r < size && c >= 0 && c < size) { mat[r][c] = v ? 1 : 0; if (isRes) resv[r][c] = 1; } };
        const finder = (r0, c0) => {
          for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
            const inB = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
            const dark = inB && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
            setMod(r0 + dr, c0 + dc, dark);
          }
        };
        finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
        const ALIGN = [[], [], [18], [22], [26], [30], [34]];
        for (const a of ALIGN[ver]) {
          for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
            setMod(a + dr, a + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
        for (let i = 8; i < size - 8; i++) { setMod(6, i, i % 2 === 0); setMod(i, 6, i % 2 === 0); }
        setMod(size - 8, 8, 1);
        for (let i = 0; i < 9; i++) { resv[8][i] = 1; resv[i][8] = 1; }
        for (let i = 0; i < 8; i++) { resv[8][size - 1 - i] = 1; resv[size - 1 - i][8] = 1; }

        let bitIdx = 0;
        for (let col = size - 1; col > 0; col -= 2) {
          if (col === 6) col--;
          const up = (((size - 1 - col) >> 1) & 1) === 0;
          for (let step = 0; step < size; step++) {
            const r = up ? size - 1 - step : step;
            for (const c of [col, col - 1]) {
              if (resv[r][c]) continue;
              const bit = bitIdx < finalCw.length * 8 ? ((finalCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) : 0;
              bitIdx++;
              mat[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0); // Mask 0
            }
          }
        }
        // Format bits for Level L (01), Mask 0 (000) -> 0b111011111000100
        const fmt = 0b111011111000100;
        const fCoords1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
        const fCoords2 = [[size-1,8],[size-2,8],[size-3,8],[size-4,8],[size-5,8],[size-6,8],[size-7,8],[8,size-8],[8,size-7],[8,size-6],[8,size-5],[8,size-4],[8,size-3],[8,size-2],[8,size-1]];
        for (let i = 0; i < 15; i++) {
          const v = (fmt >> (14 - i)) & 1;
          mat[fCoords1[i][0]][fCoords1[i][1]] = v;
          mat[fCoords2[i][0]][fCoords2[i][1]] = v;
        }
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        const label = `QR kód pro připojení do lobby: ${text}`;
        svg.setAttribute('viewBox', `0 0 ${size + 2} ${size + 2}`);
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', label);
        const titleEl = document.createElementNS(NS, 'title');
        titleEl.textContent = label;
        svg.appendChild(titleEl);
        let d = '';
        for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
          if (mat[r][c] === 1) d += `M${c + 1},${r + 1}h1v1h-1z`;
        }
        const pathEl = document.createElementNS(NS, 'path');
        pathEl.setAttribute('d', d); pathEl.setAttribute('fill', '#090d16');
        svg.appendChild(pathEl);
        return svg;
      }
