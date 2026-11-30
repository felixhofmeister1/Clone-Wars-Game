#!/usr/bin/env node
/* =============================================================================
 * build-world-dem.js — Generates the built-in world that ships inside the game,
 * so it can fly without network access to the tile servers (for example when
 * published as a single self-contained page):
 *
 *   node tools/build-world-dem.js [cacheDir]
 *
 * js/data/world-dem.js — elevation from the AWS Open Data "Terrarium" tiles
 * (SRTM / ETOPO1 / GMTED based), fetched with curl into cacheDir:
 *  • Global grid: the 8x8 zoom-3 Web-Mercator tiles stitched into a 2048²
 *    8-bit grid. 0 = water (below sea level); otherwise
 *    h = ((v - 1) / 254)² · 6500 m (square-root encoding keeps the lowlands
 *    precise).
 *  • Airport patches: a 256² zoom-8 window (≈ ±50–78 km) centred on every
 *    airport in the network, in 2 m steps, -1 = water.
 *  Both are predicted with the LOCO-I median edge detector, the residuals
 *  deflated and base64'd (patch residuals zigzag-coded and split into low and
 *  high byte planes); the browser inflates them with DecompressionStream.
 *
 * js/data/world-imagery.js — NASA Blue Marble (public domain, 4096x2048
 * equirectangular, as shipped in the three-globe npm package), used to colour
 * the built-in scenery.
 * ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CACHE = process.argv[2] || '/tmp/terrarium-cache';
const URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const G_Z = 3, P_Z = 8, P_N = 256, H_MAX = 6500;
const GLOBE_TGZ = 'https://registry.npmjs.org/three-globe/-/three-globe-2.45.3.tgz';
const GLOBE_IMG = 'package/example/img/earth-blue-marble.jpg';

const { AIRPORTS } = require(path.join(ROOT, 'js/data/airports.js'));

/* ---------------------------------------------------------- minimal PNG */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : 0;
  if (!bpp) throw new Error(`unsupported colour type ${ct}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0, b = y ? out[dst - stride + i] : 0, c = i >= bpp && y ? out[dst - stride + i - bpp] : 0;
      let v;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      out[dst + i] = v & 255;
    }
  }
  // Terrarium: h = R·256 + G + B/256 − 32768
  const elev = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) elev[i] = out[i * bpp] * 256 + out[i * bpp + 1] + out[i * bpp + 2] / 256 - 32768;
  return { w, h, elev };
}

/* ------------------------------------------------------------- download */
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, (err) => (err ? reject(err) : resolve())));
function fetchTile(z, x, y) {
  const file = path.join(CACHE, `${z}_${x}_${y}.png`);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return Promise.resolve(file);
  return run('curl', ['-sS', '-f', '--retry', '3', '-o', file, URL(z, x, y)]).then(() => file);
}
async function fetchAll(list, par = 12) {
  let i = 0;
  const worker = async () => { while (i < list.length) { const [z, x, y] = list[i++]; await fetchTile(z, x, y); } };
  await Promise.all(Array.from({ length: par }, worker));
}
const tileCache = new Map();
function tile(z, x, y) {
  const k = `${z}/${x}/${y}`;
  if (!tileCache.has(k)) tileCache.set(k, decodePng(fs.readFileSync(path.join(CACHE, `${z}_${x}_${y}.png`))).elev);
  return tileCache.get(k);
}

const lonToPx = (lon, z) => ((lon + 180) / 360) * 256 * (1 << z);
const latToPx = (lat, z) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 * (1 << z); };

// LOCO-I median edge detector on the already-coded neighbours (left A, up B, up-left C).
function predict(a, i, x, y, n) {
  if (!x) return y ? a[i - n] : 0;
  if (!y) return a[i - 1];
  const A = a[i - 1], B = a[i - n], C = a[i - n - 1];
  return C >= Math.max(A, B) ? Math.min(A, B) : C <= Math.min(A, B) ? Math.max(A, B) : A + B - C;
}

(async () => {
  fs.mkdirSync(CACHE, { recursive: true });
  // ---- tile lists
  const gList = [];
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) gList.push([G_Z, x, y]);
  const patches = AIRPORTS.map((ap) => ({
    icao: ap.icao, ox: Math.round(lonToPx(ap.lon, P_Z)) - P_N / 2, oy: Math.round(latToPx(ap.lat, P_Z)) - P_N / 2,
  }));
  const pSet = new Map();
  for (const p of patches) {
    for (let ty = Math.floor(p.oy / 256); ty <= Math.floor((p.oy + P_N - 1) / 256); ty++)
      for (let tx = Math.floor(p.ox / 256); tx <= Math.floor((p.ox + P_N - 1) / 256); tx++) {
        const n = 1 << P_Z, wx = ((tx % n) + n) % n;
        pSet.set(`${wx}/${ty}`, [P_Z, wx, ty]);
      }
  }
  const pList = [...pSet.values()];
  console.log(`downloading ${gList.length} global + ${pList.length} airport tiles into ${CACHE}`);
  await fetchAll([...gList, ...pList]);

  // ---- global grid
  const GN = 256 * 8, g = new Uint8Array(GN * GN);
  for (let ty = 0; ty < 8; ty++) for (let tx = 0; tx < 8; tx++) {
    const e = tile(G_Z, tx, ty);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      const h = e[y * 256 + x];
      g[(ty * 256 + y) * GN + tx * 256 + x] = h < 0 ? 0 : 1 + Math.round(Math.sqrt(Math.min(h, H_MAX) / H_MAX) * 254);
    }
  }
  const gr = new Uint8Array(GN * GN);
  for (let y = 0; y < GN; y++) for (let x = 0; x < GN; x++) { const i = y * GN + x; gr[i] = (g[i] - predict(g, i, x, y, GN)) & 255; }
  const gz = zlib.deflateSync(Buffer.from(gr), { level: 9 });

  // ---- airport patches (2 m steps, -1 = water)
  const pn = P_N * P_N, pv = new Int16Array(pn * patches.length);
  patches.forEach((p, k) => {
    const n = 1 << P_Z;
    for (let y = 0; y < P_N; y++) for (let x = 0; x < P_N; x++) {
      const gx = p.ox + x, gy = p.oy + y;
      const tx = ((Math.floor(gx / 256) % n) + n) % n, ty = Math.floor(gy / 256);
      const e = tile(P_Z, tx, ty);
      const h = e[(((gy % 256) + 256) % 256) * 256 + (((gx % 256) + 256) % 256)];
      pv[k * pn + y * P_N + x] = h < 0 ? -1 : Math.min(4500, Math.round(h / 2));
    }
  });
  const planes = Buffer.alloc(pv.length * 2);
  patches.forEach((p, k) => {
    const a = pv.subarray(k * pn, (k + 1) * pn);
    for (let y = 0; y < P_N; y++) for (let x = 0; x < P_N; x++) {
      const i = y * P_N + x, r = a[i] - predict(a, i, x, y, P_N), zz = (r << 1) ^ (r >> 31);
      planes[k * pn + i] = zz & 255; planes[pv.length + k * pn + i] = zz >> 8;
    }
  });
  const pz = zlib.deflateSync(planes, { level: 9 });

  const out = `/* Generated by tools/build-world-dem.js from AWS Terrarium elevation tiles
 * (SRTM, ETOPO1, GMTED2010 and others; see https://github.com/tilezen/joerd).
 * Built-in elevation: a 2048² zoom-3 global grid plus 256² zoom-8 patches
 * around every airport, MED-predicted and deflated; decoded by embedded.js. */
window.WORLD_DEM = {
  global: { z: ${G_Z}, n: ${GN}, hMax: ${H_MAX}, data: '${gz.toString('base64')}' },
  patches: { z: ${P_Z}, n: ${P_N}, list: ${JSON.stringify(patches.map((p) => [p.icao, p.ox, p.oy]))},
    data: '${pz.toString('base64')}' },
};
`;
  fs.writeFileSync(path.join(ROOT, 'js/data/world-dem.js'), out);
  console.log(`global ${(gz.length / 1024).toFixed(0)} KB, patches ${(pz.length / 1024).toFixed(0)} KB, file ${(out.length / 1024).toFixed(0)} KB`);

  // ---- Blue Marble imagery from the three-globe npm package
  const jpg = path.join(CACHE, GLOBE_IMG);
  if (!fs.existsSync(jpg)) {
    const tgz = path.join(CACHE, 'three-globe.tgz');
    await run('curl', ['-sS', '-f', '-o', tgz, GLOBE_TGZ]);
    await run('tar', ['xzf', tgz, '-C', CACHE, GLOBE_IMG]);
  }
  const img = fs.readFileSync(jpg);
  const out2 = `/* NASA Blue Marble (public domain, NASA Earth Observatory), 4096x2048
 * equirectangular, used by embedded.js to colour the built-in scenery. */
window.WORLD_IMAGERY = { w: 4096, h: 2048, type: 'image/jpeg', data: '${img.toString('base64')}' };
`;
  fs.writeFileSync(path.join(ROOT, 'js/data/world-imagery.js'), out2);
  console.log(`imagery ${(out2.length / 1024).toFixed(0)} KB`);
})().catch((e) => { console.error(e); process.exit(1); });
